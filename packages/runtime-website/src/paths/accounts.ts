import fs = require("node:fs")
import path = require("node:path")
import { createHash } from "node:crypto"

import sql = require("@amanda/sql")

import passthrough = require("../passthrough");
const { server, sync, rootFolder, confprovider } = passthrough

const utils = sync.require("../utils") as typeof import("../utils")

const lastfmKeyRegex = /\$lastfmkey/gm
const lastfmCallback = /\$lastfmcallback/gm
const connectionsRegex = /\$connections/gm

server.get("/link", async (res, req) => {
	const reqCookie = req.getHeader("cookie")

	utils.attachResponseAbortListener(res)

	const cookies = utils.getCookies(reqCookie)
	const session = await utils.getSession(cookies)

	if (!res.continue) return

	if (session && confprovider.config.db_enabled) {
		let template: string, connections: Awaited<ReturnType<typeof sql.orm.select<"connections">>>
		try {
			[template, connections] = await Promise.all([
				fs.promises.readFile(path.join(rootFolder, confprovider.config.alternate_personality ? "templates/link-dark.html" : "./templates/link.html"), { encoding: "utf-8" }),
				sql.orm.select("connections", { user_id: session.user_id })
			])
		} catch (e) {
			console.error(e)
			if (res.continue) res.cork(() => res.writeStatus("500").endWithoutBody(0))
			return
		}

		if (!res.continue) return

		const csrftoken = utils.generateCSRF(session.token)

		const connectionsString = connections.length
			? connections.map(c =>
				"<form action=\"/unlink\" method=\"post\">" +
					`<input type="hidden" id="csrftoken" name="csrftoken" value="${csrftoken}">` +
					`<input type="hidden" id="type" name="type" value="${c.type}">` +
					`<button type="submit">Unlink ${c.type}</button>` +
				"</form>"
			).join("<br>")
			: "None"

		const baseWebsiteCallback = `${confprovider.config.website_protocol}://${confprovider.config.website_domain}/flow?state=${utils.generateCSRF(session.token)}`

		const html = template
			.replace(lastfmKeyRegex, confprovider.config.lastfm_key)
			.replace(lastfmCallback, encodeURIComponent(`${baseWebsiteCallback}&type=lastfm`))
			.replace(connectionsRegex, connectionsString)

		let written = false

		res.cork(() => {
			if (written) return
			written = true
			res
				.writeStatus("200")
				.writeHeader("Content-Type", "text/html")
				.end(html)
		})
	} else {
		if (!res.continue) return
		utils.redirect(res, "/login")
	}
})

server.post("/unlink", async (res, req) => {
	const reqCookie = req.getHeader("cookie")
	const reqLength = req.getHeader("content-length")
	const reqType = req.getHeader("content-type")
	const reqOrigin = req.getHeader("origin")
	const reqReferrer = req.getHeader("referer")
	const reqHost = req.getHeader("host")

	if (!reqLength || Number.isNaN(Number(reqLength))) return void res.writeStatus("411").endWithoutBody(0)
	if (Number(reqLength) > 130) return void res.writeStatus("413").endWithoutBody(0)
	if (reqType !== "application/x-www-form-urlencoded") return void res.writeStatus("415").endWithoutBody(0)

	utils.attachResponseAbortListener(res)

	let body: Buffer | undefined
	try {
		body = await utils.requestBody(res, Number(reqLength))
	} catch {
		if (!res.continue) return
		let written = false
		return void res.cork(() => {
			if (written) return
			written = true
			res.writeStatus("408").endWithoutBody(0)
		})
	}

	if (!res.continue) return

	const cookies = utils.getCookies(reqCookie)
	const session = await utils.getSession(cookies)

	if (!res.continue) return

	if (!session) {
		let written = false
		return void res.cork(() => {
			if (written) return
			written = true
			res.writeStatus("401").endWithoutBody(0)
		})
	}

	new utils.FormValidator()
		.trust({ origin: reqOrigin, referrer: reqReferrer, host: reqHost, body, contentType: reqType })
		.ensureParams(["type", "csrftoken"])
		.useCSRF(session.token)
		.do(
			state => confprovider.config.db_enabled
				? sql.orm.get("connections", {
					user_id: session.user_id,
					type: state.params.get("type") as unknown as undefined
				})
				: void 0,
			v => !!v,
			[400, "Connection not linked"]
		)
		.go()
		.then(async (state) => {
			if (!res.continue) return

			const deleted = await sql.orm.delete("connections", {
				user_id: session.user_id,
				type: state.params.get("type") as unknown as undefined
			}).then(() => true, e => { // NOSONAR
				console.error(e)
				return false
			})

			if (!res.continue) return

			let written = false

			res.cork(() => {
				if (written) return
				written = true
				res
					.writeStatus(deleted ? "200" : "500")
					.writeHeader("Content-Type", "text/plain")
					.end(deleted ? "Unlinked successfully" : "Failed to unlink")
			})
		})
		.catch(error => {
			if (!res.continue) return

			let written = false

			res.cork(() => {
				if (written) return
				written = true
				res
					.writeStatus(String(error[0]))
					.writeHeader("Content-Type", "text/plain")
					.end(error[1])
			})
		})
})

server.get("/flow", async (res, req) => {
	let searchParams: URLSearchParams | undefined
	try {
		searchParams = new URLSearchParams(req.getQuery())
	} catch {
		res
			.writeStatus("500")
			.endWithoutBody(0)
		return
	}

	utils.attachResponseAbortListener(res)

	const session = await utils.getSession(utils.getCookies(req.getHeader("cookie")))
	if (!res.continue) return

	new utils.Validator()
		.do(
			() => searchParams!.has("state") && searchParams!.has("token") && searchParams!.has("type"),
			true,
			[400, "Missing params"]
		).do(
			() => !!session,
			true,
			[401, "Not logged in"]
		).do(
			() => utils.checkCSRF(searchParams!.get("state")!, session!.token, true),
			true,
			[403, "Invalid state. Start linking again from /link"]
		).do(
			() => confprovider.config.db_enabled,
			true,
			[500, "Database not enabled"]
		).do(
			() => sql.orm.get("connections", {
				user_id: session!.user_id,
				type: searchParams!.get("type") as unknown as undefined
			}).then(r => !r),
			true,
			[403, "Already connected"]
		).do(
			async () => {
				if (!res.continue) return ""

				const type = searchParams!.get("type")

				if (type === "lastfm") {
					const params = new URLSearchParams({
						method: "auth.getSession",
						token: searchParams!.get("token")!,
						api_key: confprovider.config.lastfm_key
					})

					const orderedWithSecret = `${Array.from(params.keys()).sort((a, b) => a.localeCompare(b)).map(param => `${param}${params.get(param)!}`).join("")}${confprovider.config.lastfm_sec}`
					const signature = createHash("md5").update(orderedWithSecret).digest("hex") // NOSONAR
					const session = await fetch(`https://ws.audioscrobbler.com/2.0/?${params.toString()}&api_sig=${signature}&format=json`)
						.then(d => d.json())
					return session.session.key as string
				} else throw new Error("INVALID_TYPE")
			},
			i => !!i,
			[400, "Invalid token"],
			"access"
		)
		.go()
		.then(async (state) => {
			const inserted = await sql.orm.insert("connections", {
				user_id: session!.user_id,
				access: state.access,
				type: searchParams!.get("type") as unknown as undefined
			}).then(() => true, e => { // NOSONAR
				console.error(e)
				return false
			})

			if (!res.continue) return
			if (inserted) return utils.redirect(res, "/link")

			let written = false
			res.cork(() => {
				if (written) return
				written = true
				res
					.writeStatus("500")
					.writeHeader("Content-Type", "text/plain")
					.end("Failed to save the connection")
			})
		})
		.catch(error => {
			if (!res.continue) return
			let written = false
			res.cork(() => {
				if (written) return
				written = true
				res
					.writeStatus(String(error[0]))
					.writeHeader("Content-Type", "text/plain")
					.end(error[1])
			})
		})
})
