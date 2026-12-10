// @ts-check

/**
 * A function to replace wildcard (%variable) strings with information from runtime
 * @param {string} string The string from lang
 * @param {{[variable: string]: any}} properties example: `{ "username": "PapiOphidian" }`
 * @returns {string}
 */
function replace(string, properties = {}) {
	let value = string
	for (const item of Object.keys(properties)) {
		value = value.split(`%${item}`).join(String(properties[item]))
	}
	return value
}

module.exports = replace
