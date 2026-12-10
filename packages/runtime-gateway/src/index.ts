import "@amanda/logger"

import fs = require("node:fs")
import path = require("node:path")

import { Client } from "cloudstorm"
import { SnowTransfer } from "snowtransfer"

import sync = require("@amanda/sync")
import confprovider = require("@amanda/config")
import sql = require("@amanda/sql")
import WebsiteConnector = require("@amanda/web-internal")
import REPLProvider = require("@amanda/repl")
import redis = require("@amanda/redis")

import { type APIVoiceState, AllowedMentionsTypes } from "discord-api-types/v10"

const sharedUtils = sync.require("@amanda/shared-utils") as typeof import("@amanda/shared-utils")

const toSessionsJSON = path.join(__dirname, "../sessions.json")

type SQL = typeof sql

let alreadyStartedUpdates = false
let shardInfoChanged = false
let alreadyWrote = false
const _oldShards = confprovider.config.shards
const _oldTotalShards = confprovider.config.total_shards

const webconnector = new WebsiteConnector("/gateway")
const clientID = Buffer.from(confprovider.config.current_token.split(".")[0], "base64").toString("utf8")
const snow = new SnowTransfer(confprovider.config.current_token, {
	allowed_mentions: {
		parse: [AllowedMentionsTypes.Role, AllowedMentionsTypes.User]
	}
})

confprovider.addCallback(() => {
	if (!confprovider.config.shards.every((item, index) => _oldShards[index] === item)) shardInfoChanged = true
	if (confprovider.config.total_shards !== _oldTotalShards) shardInfoChanged = true
})

/** Bots can be in one voice channel per guild, so Amanda's own states are keyed per guild */
function voiceKey(userID: string, guildID: string): string {
	return userID === clientID ? `${userID}.${guildID}` : userID
}

async function updateVoiceState(state: APIVoiceState, modifyIndex = true) {
	if (!state.guild_id) return
	const key = voiceKey(state.user_id, state.guild_id)
	let promise: Promise<void>
	if (state.channel_id === null) {
		const old = await redis.GET<APIVoiceState>("voice", key)
		promise = redis.DEL("voice", key, old?.channel_id && modifyIndex ? `vcs.${old.channel_id}` : void 0)
	} else promise = redis.SET("voice", key, state, modifyIndex ? `vcs.${state.channel_id}` : void 0)
	await Promise.all([
		promise,
		state.channel_id ? redis.SADD(`${state.guild_id}.channels`, state.channel_id) : Promise.resolve(void 0)
	])
}

let client: Client | undefined

(async () => {
	const [sessionStats, sessionData] = await Promise.all([fs.promises.stat(toSessionsJSON), fs.promises.readFile(toSessionsJSON, { encoding: "utf8" })]).catch(() => ([void 0, void 0]))

	let resumeData: ReturnType<Client["getResumeData"]> | undefined
	if (sessionData && sessionStats && sessionStats.mtimeMs >= (Date.now() - (1000 * 60 * 1.5))) {
		try {
			resumeData = JSON.parse(sessionData)
		} catch (e) {
			console.error("Session JSON was corrupt. Not resuming", e)
		}
	}
	const willResume = !!resumeData

	client = new Client(confprovider.config.current_token, {
		shards: confprovider.config.shards,
		totalShards: confprovider.config.total_shards,
		intents: ["GUILD_VOICE_STATES", "GUILDS", "GUILD_MESSAGES", "DIRECT_MESSAGES"],
		snowtransferInstance: snow,
		resumeData,
		ws: {
			compress: false,
			encoding: "json"
		}
	})

	if (willResume) console.log("Setup previous resume info from session JSON for all shards")

	webconnector.on("open", () => {
		setTimeout(() => {
			webconnector.send({ op: 0, t: "SHARD_LIST", d: confprovider.config.shards }).catch(console.error)
			console.log("Sent shard list to website")
		}, 1000)
	})

	await sql.connect()
	await redis.connect()

	void new REPLProvider({ client, webconnector, confprovider, sql, startAnnouncement })
	client.on("debug", d => console.log(d))
	client.on("error", e => console.error(e))
	client.on("event", async packet => {
		try {
			switch (packet.t) {

			case "VOICE_STATE_UPDATE":
				await updateVoiceState(packet.d).catch(console.error)
				break

			case "GUILD_CREATE": {
				const vcs = await redis.SMEMBERS(`${packet.d.id}.channels`)
				await redis.SREM(`${packet.d.id}.channels`, vcs) // remove all old voice channels as new ones will be populated
				// GUILD_CREATE voice states don't include the guild_id
				const states = (packet.d.voice_states ?? []).map(state => ({ ...state, guild_id: packet.d.id }))
				Promise.all([
					redis.SADD("guilds", packet.d.id), // Our SADD removes dupes
					redis.SADD(`${packet.d.id}.channels`, packet.d.channels.filter(c => c.type === 2).map(c => c.id)), // add voice channels to index
					...states.map(state => updateVoiceState(state, false)) // add voice states but dont add to index sequentually. Add all from each vc in 1 command below
				]).catch(console.error)

				const uniqueActiveVCs = new Map<string, Array<string>>()
				for (const state of states) {
					const key = voiceKey(state.user_id, state.guild_id)
					if (uniqueActiveVCs.has(state.channel_id!)) uniqueActiveVCs.get(state.channel_id!)!.push(key)
					else uniqueActiveVCs.set(state.channel_id!, [key])
				}
				for (const [channel, users] of uniqueActiveVCs) redis.SADD(`vcs.${channel}`, users).catch(console.error)
				return // do not send this
			}

			case "GUILD_DELETE": {
				if (packet.d.unavailable) return // specifically do not send this event as it's not used by Amanda
				const [vcs] = await Promise.all([
					redis.SMEMBERS(`${packet.d.id}.channels`), // get all old vcs to delete states
					redis.SREM("guilds", packet.d.id) // remove from guilds index
				])
				redis.SREM(`${packet.d.id}.channels`, vcs, true).catch(console.error) // we got all old vcs. Delete them from the index
				const members = await Promise.all(vcs.map(vc => redis.SMEMBERS(`vcs.${vc}`))) // Get all voice states for each voice channel if any
				for (let index = 0; index < members.length; index++) {
					redis.SREM(`vcs.${vcs[index]}`, members[index], true).catch(console.error) // remove members from voice state index and drop it for channel
					for (const member of members[index]) redis.DEL("voice", member).catch(console.error) // remove data
				}
				return // do not send this
			}

			case "CHANNEL_DELETE": {
				if (packet.d.type !== 2) return // do not send this
				if (!packet.d.guild_id) return // do not send this
				redis.SREM(`${packet.d.guild_id}.channels`, packet.d.id).catch(console.error)
				const members = await redis.SMEMBERS(`vcs.${packet.d.id}`)
				Promise.all([
					redis.SREM(`vcs.${packet.d.id}`, members, true),
					...members.map(m => redis.DEL("voice", m))
				]).catch(console.error)
				return // do not send this
			}

			case "READY":
			case "RESUMED": {
				if (!alreadyStartedUpdates) {
					alreadyStartedUpdates = true
					await refresh().catch(console.error)
					update()

					updateInterval = setInterval(() => update(), updateTime)
					setInterval(() => refresh().catch(console.error), refreshTime)
				}

				break
			}

			case "MESSAGE_CREATE": {
				if (packet.d.author.bot) return
				if (packet.d.content.startsWith(`<@${clientID}>`)) {
					await snow.channel.startChannelTyping(packet.d.channel_id).catch(() => void 0)

					const prompt = packet.d.content.slice(`<@${clientID}>`.length)
					const content = await sharedUtils.sendMessageToAI(packet.d.author.username, packet.d.channel_id, prompt)

					return snow.channel.createMessage(packet.d.channel_id, {
						message_reference: {
							message_id: packet.d.id,
							channel_id: packet.d.channel_id,
							guild_id: packet.d.guild_id
						},
						content: content.length > 2000 ? `${content.slice(0, 1990)}…` : content
					}).catch(() => void 0)
				}
				break
			}

			default: break
			}
		} catch (e) {
			console.error(e)
			return
		}

		webconnector.send(packet).catch(() => void 0)
	})

	await client.connect()

	webconnector.on("message", data => {
		const parsed = data

		if (parsed.t === "SEND_MESSAGE" && parsed.d && typeof parsed.d.shard_id === "number") {
			const shard = Object.entries(client!.shardManager.shards).find(e => e[0] == parsed.d.shard_id)?.[1]
			if (!shard) return console.warn(`Shard ${parsed.d.shard_id} doesn't exist in this cluster`)
			delete parsed.d.shard_id
			delete parsed.t
			shard.connector.sendMessage(parsed).catch(console.error)
		}
	})
})().catch(console.error)

process.stdin.resume()

function exitHandler(...params: Array<unknown>) {
	console.warn(...params)
	if (shardInfoChanged) {
		try {
			fs.unlinkSync(toSessionsJSON)
		} catch {
			void 0
		}
		process.exit()
	}
	if (alreadyWrote) return
	alreadyWrote = true

	const data = client?.getResumeData()
	if (data) {
		fs.writeFileSync(toSessionsJSON, JSON.stringify(data))
		console.log("Wrote session data to fs to restore later")
	}

	if (params.length > 1 && params[0] === "SIGINT" && params[1] === 2) process.exit()
}


// statuses


const refreshTime = 15 * 60 * 1000
const updateTime = 5 * 60 * 1000

let messages: Array<import("@amanda/sql/src/orm").InferModelDef<SQL["orm"]["tables"]["status_messages"]>> = [],
	ranges: Array<import("@amanda/sql/src/orm").InferModelDef<SQL["orm"]["tables"]["status_ranges"]>> = [],
	users: Array<import("@amanda/sql/src/orm").InferModelDef<SQL["orm"]["tables"]["status_users"]>> = [],
	updateInterval: globalThis.NodeJS.Timeout | undefined

let enqueued: globalThis.NodeJS.Timeout | undefined

const activities = {
	"PLAYING": 0 as const,
	"STREAMING": 1 as const,
	"LISTENING": 2 as const,
	"WATCHING": 3 as const,
	"CUSTOM": 4 as const,
	"COMPETING": 5 as const
}

const activityPrefixes = {
	0: "Playing ",
	1: "Streaming ",
	2: "Listening to ",
	3: "Watching ",
	4: "",
	5: "Competing in "
}

function startAnnouncement(duration: number, message: string) {
	if (!client) return console.error("Client doesn't exist in start announcement")
	if (updateInterval) clearInterval(updateInterval)
	if (enqueued) clearTimeout(enqueued)

	updateInterval = void 0
	enqueued = void 0

	client.presenceUpdate({
		activities: [{
			name: "Announcement",
			state: message,
			type: 4,
			url: "https://www.twitch.tv/papiophidian/"
		}]
	}).catch(console.error)

	enqueued = setTimeout(() => {
		update()
		updateInterval = setInterval(() => update(), updateTime)
	}, duration)
}

async function refresh() {
	const [_messages, _ranges, _users] = await Promise.all([
		sql.orm.select("status_messages", void 0, { select: ["id", "dates", "users", "message", "type", "demote"] }),
		sql.orm.select("status_ranges", void 0, { select: ["label", "start_month", "start_day", "end_month", "end_day"] }),
		sql.orm.select("status_users", void 0, { select: ["label", "user_id"] })
	])

	messages = _messages
	ranges = _ranges
	users = _users
}

function getCurrentGroups(): Array<string> {
	return users.filter(o => o.user_id === clientID).map(o => o.label)
}

function getCurrentRanges() {
	const date = new Date()
	const currentMonth = date.getMonth() + 1
	const currentDate = date.getDate()
	return ranges.filter(range => {
		// Four types of matching:
		// 1. If months specified and dates specified, convert DB data to timestamp and compare
		// 2. If months specified and dates not, check month within range
		// 3. If dates specified and months not, check dates within range
		// 4. If nothing specified, date is always within range.
		const monthSpecified = !(range.start_month === null || range.end_month === null)
		const dateSpecified = !(range.start_day === null || range.end_day === null)
		if (monthSpecified && dateSpecified) {
			// Case 1
			return inWrappingRange(currentMonth * 100 + currentDate, range.start_month * 100 + range.start_day, range.end_month * 100 + range.end_day)
		} else if (monthSpecified) {
			// Case 2
			return inWrappingRange(currentMonth, range.start_month, range.end_month)
		} else if (dateSpecified) {
			// Case 3
			return inWrappingRange(currentDate, range.start_day, range.end_day)
		} else {
			// Case 4
			return true
		}
	}).map(range => range.label)
}

// a start after the end means the range wraps around the end of the year/month
function inWrappingRange(value: number, start: number, end: number): boolean {
	return start <= end ? start <= value && value <= end : value >= start || value <= end
}

function getMatchingMessages() {
	const currentRanges = getCurrentRanges()
	const groupsBotIsIn = getCurrentGroups()
	const regional: typeof messages = []
	let constant: typeof messages = []
	messages.forEach(message => {
		if (message.dates && !currentRanges.includes(message.dates)) return false // criteria exists and didn't match
		if (message.users && !groupsBotIsIn.includes(message.users)) return false // criteria exists and didn't match
		if (message.dates) regional.push(message) // this is regional, it already matched, so it gets priority
		if (!message.dates) constant.push(message) // this isn't regional, so it doesn't get priority
	})
	if (regional.length) constant = constant.filter(message => message.demote === 0) // if regional statuses are available, filter out demotable non-regional. (demote has no effect on regional)
	return regional.concat(constant)
}

function update() {
	if (!client) return console.error("Client wasnt available in presence update")
	const choices = getMatchingMessages()
	// console.log(JSON.stringify(choices, null, 4))
	const choice = sharedUtils.arrayRandom(choices)

	if (choice) {
		const type: number = activities[choice.type as keyof typeof activities] ?? choice.type ?? 0
		const prefix = activityPrefixes[type as keyof typeof activityPrefixes] ?? ""

		const message = `${prefix}${choice.message} | /help | ${confprovider.config.cluster_id}`

		client.presenceUpdate({
			activities: [{
				name: type === 4 ? "Custom" : message,
				state: type === 4 ? message : void 0,
				type: type,
				url: "https://www.twitch.tv/papiophidian/"
			}]
		}).catch(console.error)
	} else console.error("Warning: no status messages available!")
}

process.on("exit", exitHandler)
process.on("SIGINT", exitHandler)
process.on("SIGUSR1", exitHandler)
process.on("SIGUSR2", exitHandler)
