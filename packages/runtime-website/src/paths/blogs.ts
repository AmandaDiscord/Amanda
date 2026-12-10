import fs = require("node:fs")
import path = require("node:path")

import marked = require("marked")

import passthrough = require("../passthrough");
const { server, sync, rootFolder, confprovider } = passthrough

const utils = sync.require("../utils") as typeof import("../utils")

const dashRegex = /-/g
const bodyRegex = /\$body/gm
const timestampRegex = /\$timestamp/gm
const titleRegex = /\$title/gm
const bodyShortRegex = /\$bodyshort/gm
const modifiedRegex = /\$modified/gm

server.get("/blogs", async (res) => {
	utils.attachResponseAbortListener(res)

	let template: string, stats: Array<{ name: string, stats: fs.Stats }>
	try {
		let blogsDir: Array<string>
		[template, blogsDir] = await Promise.all([
			fs.promises.readFile(path.join(rootFolder, confprovider.config.alternate_personality ? "templates/blogs-dark.html" : "./templates/blogs.html"), { encoding: "utf-8" }),
			fs.promises.readdir(path.join(rootFolder, "./blogs"))
		])

		if (!res.continue) return

		stats = await Promise.all(
			blogsDir.map(blog => fs.promises.stat(path.join(rootFolder, `./blogs/${blog}`))
				.then(i => ({ name: blog, stats: i })))
		)
	} catch (e) {
		console.error(e)
		if (res.continue) res.cork(() => res.writeStatus("500").endWithoutBody(0))
		return
	}

	if (!res.continue) return

	const htmlData = stats
		.sort((a, b) => b.stats.ctimeMs - a.stats.ctimeMs)
		.map(blog => {
			const name = path.parse(blog.name).name
			return "<h2 class=\"heading-box\">" +
				`Blog from ${blog.stats.ctime.getMonth() + 1}/${blog.stats.ctime.getDate()}/${blog.stats.ctime.getFullYear()}` +
			"</h2>" +
			"<div class=\"section\">" +
				`<a href="/blog/${name}">` +
					`${name.replaceAll(dashRegex, " ").split(" ").map(s => `${s.charAt(0).toUpperCase()}${s.slice(1)}`).join(" ")}` +
				"</a>" +
			"</div>"
		}).join("\n")

	const template2 = template.replace(bodyRegex, () => htmlData)

	let written = false

	res.cork(() => {
		if (written) return
		written = true
		res
			.writeStatus("200")
			.writeHeader("Content-Type", "text/html")
			.end(template2)
	})
})

server.get("/blog/:blogID", async (res, req) => {
	utils.attachResponseAbortListener(res)

	const blogID = req.getParameter(0)!
	const title = blogID.split("-").map(i => `${i.charAt(0).toUpperCase()}${i.slice(1)}`).join(" ")
	const toMD = path.join(rootFolder, `./blogs/${blogID}.md`)
	if (!toMD.startsWith(`${path.join(rootFolder, "blogs")}${path.sep}`)) return utils.streamFile("404.html", res, void 0, void 0, false, 404)
	const stat = await fs.promises.stat(toMD).catch(() => void 0)

	if (!stat) {
		if (!res.continue) return
		return utils.streamFile("404.html", res, void 0, void 0, false, 404)
	}

	if (!res.continue) return

	let template: string, data: string

	try {
		[template, data] = await Promise.all([
			fs.promises.readFile(path.join(rootFolder, confprovider.config.alternate_personality ? "templates/blog-dark.html" : "./templates/blog.html"), { encoding: "utf-8" }),
			fs.promises.readFile(toMD, { encoding: "utf-8" })
		])
	} catch {
		if (!res.continue) return
		return utils.streamFile("404.html", res, void 0, void 0, false, 404)
	}

	if (!res.continue) return

	const rendered = await marked.marked(data)

	if (!res.continue) return

	const sliced = data.slice(0, 60)
	const short = data.length > 60 ? `${sliced}...` : sliced
	const html = template
		.replace(titleRegex, () => title)
		.replace(timestampRegex, stat.ctime.toISOString())
		.replace(modifiedRegex, stat.mtime.toISOString())
		.replace(bodyShortRegex, () => short)
		.replace(bodyRegex, () => rendered)

	let written = false

	res.cork(() => {
		if (written) return
		written = true
		res
			.writeStatus("200")
			.writeHeader("Content-Type", "text/html")
			.end(html)
	})
})
