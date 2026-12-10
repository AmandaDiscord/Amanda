import passthrough = require("../passthrough")
const { sync, server, confprovider, queues, sessions, sessionGuildIndex } = passthrough

import redis = require("@amanda/redis")

import type { Queue } from "../music/queue"
import type { Track } from "../music/tracktypes"
import type { WebSocket as UWS, WebSocketBehavior } from "uWebSockets.js"
import { APIVoiceState } from "discord-api-types/v10"

const wstickets = sync.require("../wstickets") as typeof import("../wstickets")

const opcodes = {
	IDENTIFY: 1,
	ACKNOWLEDGE: 2,
	STATE: 3,
	TRACK_ADD: 4,
	TRACK_REMOVE: 5,
	TRACK_UPDATE: 6,
	NEXT: 7,
	TIME_UPDATE: 8,
	TOGGLE_PLAYBACK: 9,
	SKIP: 10,
	STOP: 11,
	ATTRIBUTES_CHANGE: 12,
	CLEAR_QUEUE: 13,
	LISTENERS_UPDATE: 14,
	TRACK_PLAY_NOW: 15,
	SEEK: 16,
	ERROR: 17
}

type Packet<T> = {
	op?: number;
	d?: T;
	nonce?: number | null;
}

const opcodeMethodMap = new Map<number, "identify" | "sendState" | "togglePlayback" | "requestSkip" | "requestStop" | "requestAttributesChange" | "requestClearQueue" | "requestTrackRemove" | "requestPlayNow" | "requestSeek">([
	[opcodes.IDENTIFY, "identify"],
	[opcodes.STATE, "sendState"],
	[opcodes.TOGGLE_PLAYBACK, "togglePlayback"],
	[opcodes.SKIP, "requestSkip"],
	[opcodes.STOP, "requestStop"],
	[opcodes.ATTRIBUTES_CHANGE, "requestAttributesChange"],
	[opcodes.CLEAR_QUEUE, "requestClearQueue"],
	[opcodes.TRACK_REMOVE, "requestTrackRemove"],
	[opcodes.TRACK_PLAY_NOW, "requestPlayNow"],
	[opcodes.SEEK, "requestSeek"]
])


export class Session {
	public loggedin = false
	public guild: string | null = null
	public user: string | null = null
	private closed = false

	public constructor(public readonly ws: UWS<unknown>) {
		setTimeout(() => {
			if (!this.loggedin) this.cleanClose()
		}, 5000)
	}

	public send(data: Packet<unknown>): void {
		if (this.closed) return
		const d = JSON.stringify(data)
		const result = this.ws.send(d)

		switch (result) {
		case 0:
			console.warn("message was added to a queue that will drain over time due to backpressure")
			break

		case 1: break

		case 2:
			console.error("message dropped due to backpressure limit")
			break

		default:
			console.warn("NOTHING HAPPENED???")
			break
		}
	}

	public onClose(): void {
		this.closed = true
		this.loggedin = false
		console.log(`WebSocket disconnected: ${this.user ?? "Unauthenticated"}`)
		this.removeFromIndexes()
		console.log(`${sessions.size} sessions in memory`)
	}

	/** Remove this session from the indexes if it still owns its slots and close the socket */
	public invalidate(): void {
		this.removeFromIndexes()
		this.loggedin = false
		this.cleanClose()
	}

	private removeFromIndexes(): void {
		// Only delete entries this session owns. A replacement session for the same user may have already taken the slot
		if (!this.user || sessions.get(this.user) !== this) return
		sessions.delete(this.user)
		if (this.guild) {
			sessionGuildIndex.get(this.guild)?.delete(this.user)
			if (!sessionGuildIndex.get(this.guild)?.size) sessionGuildIndex.delete(this.guild)
		}
	}

	private deny(data: Packet<unknown> | undefined, code: string): void {
		this.send({ op: opcodes.ERROR, nonce: data?.nonce ?? null, d: { code } })
	}

	public async identify(data: Packet<{ channel_id?: string; timestamp?: number; ticket?: string }>): Promise<void> {
		if (this.loggedin) return this.cleanClose()
		if (data?.d && typeof data.d.ticket === "string" && typeof data.d.channel_id === "string" && typeof data.d.timestamp === "number") {
			const serverTimeDiff = Date.now() - data.d.timestamp
			if (!confprovider.config.db_enabled) return this.deny(data, "UNAVAILABLE")

			// Redeem the single-use ticket minted when the dashboard page was rendered.
			// The long-lived auth token never leaves the HttpOnly cookie
			const redeemed = wstickets.redeem(data.d.ticket)
			if (redeemed?.channelID !== data.d.channel_id) return this.deny(data, "AUTH_FAILED")

			const state = await redis.GET<APIVoiceState>("voice", redeemed.userID)
			if (!state) {
				console.warn(`Fake user tried to identify: ${redeemed.userID}`)
				return this.deny(data, "NO_VOICE_STATE")
			}
			const existingSession = sessions.get(redeemed.userID)
			if (existingSession) {
				// Replace the old session instead of rejecting so reconnecting clients
				// aren't locked out while their stale session waits out the idle timeout
				console.warn(`User re-identified. Replacing existing session: ${redeemed.userID}`)
				existingSession.invalidate()
			}
			// User and guild are legit
			// We don't assign these variable earlier to defend against multiple identifies
			this.loggedin = true
			this.guild = state.guild_id!
			this.user = redeemed.userID
			sessions.set(this.user!, this)
			const existing = sessionGuildIndex.get(this.guild) ?? new Set()
			existing.add(this.user!)
			sessionGuildIndex.set(this.guild, existing)
			console.log(`WebSocket identified: ${this.user}`)
			console.log(`${sessions.size} sessions in memory`)
			this.send({ op: opcodes.ACKNOWLEDGE, nonce: data.nonce ?? null, d: { serverTimeDiff } })
			this.sendState()
		}
	}

	public sendState(data?: Packet<unknown>): void {
		if (!this.loggedin) return
		const state = queues.get(this.guild!) ?? null
		let nonce: number | null = null
		if (data && typeof data.nonce === "number") nonce = data.nonce
		this.send({ op: opcodes.STATE, nonce: nonce, d: state?.toJSON() ?? null })
	}

	public cleanClose(): void {
		if (this.closed) return
		this.send({ op: opcodes.STATE, nonce: null, d: null })
		this.ws.close()
	}


	public onTrackAdd(track: Track, position: number): void {
		this.send({ op: opcodes.TRACK_ADD, d: { track: track.toObject(), position } })
	}

	public onTrackRemove(index: number): void {
		this.send({ op: opcodes.TRACK_REMOVE, d: { index } })
	}

	public onTrackUpdate(track: Track, index: number): void {
		this.send({ op: opcodes.TRACK_UPDATE, d: { track: track.toObject(), index } })
	}

	public onClearQueue(): void {
		this.send({ op: opcodes.CLEAR_QUEUE })
	}

	public onNext(): void {
		this.send({ op: opcodes.NEXT })
	}

	public onListenersUpdate(members: ReturnType<Queue["toJSON"]>["members"]): void {
		this.send({ op: opcodes.LISTENERS_UPDATE, d: { members: members } })
	}

	public onAttributesChange(queue: Queue): void {
		this.send({ op: opcodes.ATTRIBUTES_CHANGE, d: { loop: queue.loop } })
	}

	public onTimeUpdate(info: { trackStartTime: number, pausedAt: number, playing: boolean }): void {
		this.send({ op: opcodes.TIME_UPDATE, d: info })
	}

	public onStop(): void {
		this.send({ op: opcodes.STATE, nonce: null, d: null })
	}


	public allowedToAction(): boolean {
		if (!this.loggedin) return false
		const state = queues.get(this.guild!)
		if (!state) return false
		if (!state.listeners.has(this.user!)) return false
		return true
	}

	public togglePlayback(data: Packet<unknown>): void {
		const allowed = this.allowedToAction()
		if (!allowed) return this.deny(data, "NOT_LISTENING")
		const q = queues.get(this.guild!)
		if (!q) return this.cleanClose()
		q.paused = !q.paused
	}

	public requestSkip(data: Packet<unknown>): void {
		const allowed = this.allowedToAction()
		if (!allowed) return this.deny(data, "NOT_LISTENING")
		const q = queues.get(this.guild!)
		if (!q) return this.cleanClose()
		q.skip()
	}

	public requestStop(data: Packet<unknown>): void {
		const allowed = this.allowedToAction()
		if (!allowed) return this.deny(data, "NOT_LISTENING")
		const q = queues.get(this.guild!)
		if (!q) return this.cleanClose()
		q.destroy(true).catch(console.error)
	}

	public requestAttributesChange(data: Packet<{ loop?: boolean }>): void {
		const allowed = this.allowedToAction()
		if (!allowed) return this.deny(data, "NOT_LISTENING")
		const q = queues.get(this.guild!)
		if (!q) return this.cleanClose()
		if (typeof data?.d?.loop === "boolean") q.loop = data.d.loop
	}

	public requestClearQueue(data: Packet<unknown>): void {
		const allowed = this.allowedToAction()
		if (!allowed) return this.deny(data, "NOT_LISTENING")
		const q = queues.get(this.guild!)
		if (!q) return this.cleanClose()
		const removed = q.tracks.splice(1, q.tracks.length - 1)
		for (const track of removed) {
			Promise.resolve().then(() => track.destroy()).catch(console.error)
		}
		this.onClearQueue()
	}

	public requestTrackRemove(data: Packet<{ index: number }>): void {
		const allowed = this.allowedToAction()
		if (!allowed) return this.deny(data, "NOT_LISTENING")
		const q = queues.get(this.guild!)
		if (!q) return this.cleanClose()
		if (typeof data?.d?.index === "number") q.removeTrack(data.d.index).catch(console.error)
	}

	public requestPlayNow(data: Packet<{ index: number }>): void {
		const allowed = this.allowedToAction()
		if (!allowed) return this.deny(data, "NOT_LISTENING")
		const q = queues.get(this.guild!)
		if (!q) return this.cleanClose()
		if (typeof data?.d?.index === "number") {
			if (data.d.index === 0) return
			if (!q.tracks[data.d.index]) return
			const tracks = q.tracks.splice(data.d.index, 1)
			q.tracks.splice(1, 0, ...tracks)
			q.skip()
			this.sendState()
		}
	}

	public async requestSeek(data: Packet<{ time: 0 }>): Promise<void> {
		const allowed = this.allowedToAction()
		if (!allowed) return this.deny(data, "NOT_LISTENING")
		const q = queues.get(this.guild!)
		if (!q) return this.cleanClose()
		if (typeof data?.d?.time === "number" && data.d.time >= 0) {
			const result = await q.seek(data.d.time)
			if (result === 3) this.cleanClose()
		}
	}
}

server.ws("/public", {
	maxPayloadLength: 16 * 1024,
	idleTimeout: 120,

	upgrade(res, req, context) {
		const secWebSocketKey = req.getHeader("sec-websocket-key")
		const secWebSocketProtocol = req.getHeader("sec-websocket-protocol")
		const secWebSocketExtensions = req.getHeader("sec-websocket-extensions")

		res.writeStatus("101 Switching Protocols")
		res.upgrade({ session: void 0 }, secWebSocketKey, secWebSocketProtocol, secWebSocketExtensions, context)
	},
	open(ws) {
		const session = new Session(ws)
		ws.getUserData().session = session
	},
	async message(ws, message) {
		const msg = Buffer.from(message).toString()
		const session = ws.getUserData().session
		try {
			const data = JSON.parse(msg) as Packet<any>
			const method = opcodeMethodMap.get(data.op!)
			if (method) await session[method](data)
		} catch (e) {
			console.log(`${session.user ?? "Unauthenticated"} sent an invalid JSON:\n${msg}`, e)
			session.cleanClose()
		}
	},
	close(ws) {
		ws.getUserData().session.onClose()
	}
} as WebSocketBehavior<{ session: Session }>)

console.log("Public websocket API loaded")
