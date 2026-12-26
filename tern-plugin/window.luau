-- SPDX-License-Identifier: LicenseRef-MITNC-1.1
-- Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
--!nonstrict
-- Tern half of omp-discord-rpc: a widget showing what omp currently publishes to Discord,
-- and palette commands to toggle Rich Presence or set the Discord application ID.
-- The omp plugin (src/extension.ts) and its daemon keep ~/.omp/discord-rpc/{config,state}.json
-- up to date on the machine running omp and Discord.

local POLL_MS = 2000
local STALE_MS = 15000

local function dataDir(): string?
	local override = tern.getenv("OMP_DISCORD_RPC_DIR")
	if override ~= nil and override ~= "" then
		return override
	end
	local home = tern.getenv("USERPROFILE") or tern.getenv("HOME")
	if home == nil or home == "" then
		return nil
	end
	local base = tern.getenv("PI_CONFIG_DIR") or ".omp"
	home = string.gsub(home, "\\", "/")
	base = string.gsub(base, "\\", "/")
	base = string.gsub(base, "/+$", "")
	return home .. "/" .. base .. "/discord-rpc"
end

local function readJson(file: string): any
	local ok, text = pcall(tern.fs.read, file, 65536)
	if not ok or type(text) ~= "string" then
		return nil
	end
	local decoded, value = pcall(tern.json.decode, text)
	if not decoded then
		return nil
	end
	return value
end

local function readConfig(): { [string]: any }
	local dir = dataDir()
	if dir == nil then
		return {}
	end
	local value = readJson(dir .. "/config.json")
	if type(value) == "table" then
		return value
	end
	return {}
end

local function writeConfig(config: { [string]: any }): (boolean, string?)
	local dir = dataDir()
	if dir == nil then
		return false, "cannot find the home directory"
	end
	local ok, err = pcall(function()
		tern.fs.mkdir(dir)
		tern.fs.write(dir .. "/config.json", tern.json.encode(config, true))
	end)
	if not ok then
		return false, tostring(err)
	end
	return true, nil
end

local function readSnapshot()
	local cfg = readConfig()
	local dir = dataDir()
	local state = if dir ~= nil then readJson(dir .. "/state.json") else nil
	local fresh = false
	if type(state) == "table" and type(state.updatedAt) == "number" then
		local age = os.time() * 1000 - state.updatedAt
		fresh = age >= -5000 and age <= STALE_MS
	end
	return { cfg = cfg, state = state, fresh = fresh }
end

local function truncate(text: string, max: number): string
	if #text <= max then
		return text
	end
	return string.sub(text, 1, max - 1) .. "…"
end

-- status: "off" | "no_session" | "unconfigured" | "offline" | "working" | "idle"
local function describe(snapshot)
	local cfg = snapshot.cfg
	local state = snapshot.state
	local fresh = snapshot.fresh and type(state) == "table"
	local cfgEnabled = cfg.enabled ~= false

	local status: string
	local statusText: string
	local tone: string
	local text: string
	local details = ""
	local stateLine = ""

	if not cfgEnabled or (fresh and state.enabled == false) then
		status = "off"
		statusText = "Off"
		tone = "muted"
		text = "Discord: off"
	elseif not fresh or state.active ~= true then
		status = "no_session"
		statusText = "Waiting for omp"
		tone = "muted"
		text = "Discord: no session"
	elseif state.configured ~= true then
		status = "unconfigured"
		statusText = "No application ID"
		tone = "warning"
		text = "Discord: set app ID"
	elseif state.connected ~= true then
		status = "offline"
		statusText = "Not connected to Discord"
		tone = "warning"
		text = "Discord: offline"
	else
		details = if type(state.details) == "string" then state.details else ""
		stateLine = if type(state.state) == "string" then state.state else ""
		if state.working == true then
			status = "working"
			statusText = "Connected"
			tone = "accent"
			text = "Discord: " .. truncate(if details ~= "" then details else "Working", 30)
		else
			status = "idle"
			statusText = "Connected"
			tone = "muted"
			text = "Discord: idle"
		end
	end

	return {
		status = status,
		statusText = statusText,
		tone = tone,
		text = text,
		details = details,
		stateLine = stateLine,
	}
end

local function buildView(snapshot)
	local info = describe(snapshot)
	local card = {
		{ id = "status", label = "Status", text = info.statusText },
	}
	local state = snapshot.state
	if snapshot.fresh and type(state) == "table" and state.active == true then
		if info.details ~= "" then
			table.insert(card, { id = "activity", label = "Activity", text = info.details })
		end
		if type(state.model) == "string" and state.model ~= "" then
			table.insert(card, { id = "model", label = "Model", text = state.model })
		end
		if type(state.tokens) == "number" and state.tokens > 0 then
			table.insert(card, { id = "tokens", label = "Tokens", text = tostring(state.tokens) })
		end
		if type(state.subagents) == "number" and state.subagents > 0 then
			table.insert(card, { id = "subagents", label = "Subagents", text = tostring(state.subagents) })
		end
	end
	if info.status == "unconfigured" then
		table.insert(card, { id = "hint", label = "Next", text = "Run “Discord RPC: Set application ID…”" })
	end
	local view = {
		text = info.text,
		icon = "app-omp",
		tone = info.tone,
		command = "plugin.omp-discord-rpc.status",
		card = card,
	}
	return { view = view, key = tern.json.encode(view) }
end

local currentView = {
	text = "Discord",
	icon = "app-omp",
	tone = "muted",
	command = "plugin.omp-discord-rpc.status",
}
local currentKey = ""

local function recompute(force: boolean)
	local ok, snapshot = pcall(readSnapshot)
	if not ok then
		return
	end
	local built, result = pcall(buildView, snapshot)
	if not built or type(result) ~= "table" then
		return
	end
	if force or result.key ~= currentKey then
		currentKey = result.key
		currentView = result.view
		if not force then
			pcall(tern.chrome.refresh)
		end
	end
end

recompute(true)

tern.chrome.widget("presence", {
	name = "Discord RPC",
	description = "What omp is showing on your Discord profile",
	icon = "app-omp",
	styles = { "text" },
	render = function(_pane)
		return currentView
	end,
})

local function poll()
	tern.timer(POLL_MS, function()
		poll()
		recompute(false)
	end)
end
poll()

local function statusToast(cx)
	local ok, snapshot = pcall(readSnapshot)
	if not ok then
		cx:toast("error", "Discord RPC: could not read state", "Check ~/.omp/discord-rpc state files.")
		return
	end
	local info = describe(snapshot)
	local state = snapshot.state
	if info.status == "off" then
		cx:toast("info", "Discord RPC is off", "Run “Discord RPC: Toggle on/off” or /discord-rpc on in omp.")
	elseif info.status == "no_session" then
		cx:toast(
			"info",
			"Discord RPC: no active omp session",
			"Open a new omp chat (or restart omp): only sessions started after the plugin was installed load it."
		)
	elseif info.status == "unconfigured" then
		cx:toast(
			"warning",
			"Discord RPC: no application ID",
			"Run “Discord RPC: Set application ID…”. Create one at discord.com/developers/applications."
		)
	elseif info.status == "offline" then
		local sub = "Open the Discord desktop app on this computer."
		if type(state) == "table" and type(state.error) == "string" and state.error ~= "" then
			sub = state.error
		end
		cx:toast("warning", "Discord RPC: not connected to Discord", sub)
	else
		local bits = {}
		if info.details ~= "" then
			table.insert(bits, info.details)
		end
		if info.stateLine ~= "" then
			table.insert(bits, info.stateLine)
		end
		local title = if info.status == "working" then "Discord RPC: working" else "Discord RPC: idle"
		cx:toast("info", title, table.concat(bits, " · "))
	end
end

tern.command({
	id = "status",
	title = "Discord RPC: Status",
	description = "Show what omp is publishing to Discord",
	group = "omp Discord RPC",
	icon = "app-omp",
	run = statusToast,
})

tern.command({
	id = "toggle",
	title = "Discord RPC: Toggle on/off",
	description = "Turn Discord Rich Presence on or off for running omp sessions",
	group = "omp Discord RPC",
	icon = "app-omp",
	run = function(cx)
		local cfg = readConfig()
		local wasEnabled = cfg.enabled ~= false
		cfg.enabled = not wasEnabled
		local ok, err = writeConfig(cfg)
		if not ok then
			cx:toast("error", "Discord RPC: could not save config", err)
			return
		end
		recompute(false)
		cx:toast(
			"info",
			if cfg.enabled then "Discord RPC on" else "Discord RPC off",
			"Running omp sessions pick it up within a few seconds."
		)
	end,
})

tern.command({
	id = "switch-name",
	title = "Discord RPC: Switch display name (omp / Tern)",
	description = "Toggle the name shown after \"Playing\" in Discord between omp and Tern",
	group = "omp Discord RPC",
	icon = "app-omp",
	run = function(cx)
		local cfg = readConfig()
		local current = if type(cfg.app_name) == "string" and cfg.app_name ~= "" then cfg.app_name else "omp"
		local nextName = if current == "Tern" then "omp" else "Tern"
		cfg.app_name = nextName
		local ok, err = writeConfig(cfg)
		if not ok then
			cx:toast("error", "Discord RPC: could not save config", err)
			return
		end
		recompute(false)
		cx:toast(
			"info",
			"Discord RPC name: " .. nextName,
			"Running omp sessions pick it up within a few seconds."
		)
	end,
})

tern.command({
	id = "set-large-image",
	title = "Discord RPC: Set large image…",
	description = "Set the Rich Presence large image: an https image URL, an uploaded asset key, or empty for the default icon",
	group = "omp Discord RPC",
	icon = "app-omp",
	run = function(cx)
		local cfg = readConfig()
		local current = if type(cfg.large_image) == "string" then cfg.large_image else ""
		cx:prompt({
			value = current,
			placeholder = "https://… image URL, asset key, or empty for default",
			icon = "app-omp",
			action = "save",
		}):next(function(text, _err, nextCx)
			if text == nil or nextCx == nil then
				return
			end
			local value = string.gsub(text, "^%s+", "")
			value = string.gsub(value, "%s+$", "")
			local latest = readConfig()
			if value == "" then
				latest.large_image = nil
				local ok, err = writeConfig(latest)
				if not ok then
					nextCx:toast("error", "Discord RPC: could not save config", err)
					return
				end
				recompute(false)
				nextCx:toast(
					"success",
					"Discord RPC: large image reset",
					"Using the default repo icon. Running omp sessions pick it up within a few seconds."
				)
				return
			end
			if
				#value > 512
				or string.find(value, "[%s\"'<>]") ~= nil
				or (string.sub(value, 1, 8) ~= "https://" and string.match(value, "^[%w_%-%.]+$") == nil)
			then
				nextCx:toast(
					"error",
					"Discord RPC: invalid large image",
					"Use an https:// image URL, a Discord Rich Presence asset key, or leave empty for the default."
				)
				return
			end
			latest.large_image = value
			local ok, err = writeConfig(latest)
			if not ok then
				nextCx:toast("error", "Discord RPC: could not save config", err)
				return
			end
			recompute(false)
			nextCx:toast(
				"success",
				"Discord RPC: large image saved",
				"Running omp sessions pick it up within a few seconds."
			)
		end)
	end,
})

tern.command({
	id = "set-id",
	title = "Discord RPC: Set application ID…",
	description = "Set the Discord application ID used for Rich Presence",
	group = "omp Discord RPC",
	icon = "key",
	run = function(cx)
		local cfg = readConfig()
		local current = if type(cfg.client_id) == "string" then cfg.client_id else ""
		cx:prompt({
			value = current,
			placeholder = "Discord application ID (17-20 digits)",
			icon = "key",
			action = "save",
		}):next(function(text, _err, nextCx)
			if text == nil or nextCx == nil then
				return
			end
			local id = string.gsub(text, "%s+", "")
			if not (string.match(id, "^%d+$") and #id >= 17 and #id <= 20) then
				nextCx:toast(
					"error",
					"Discord RPC: invalid application ID",
					"Use the 17-20 digit Application ID from discord.com/developers/applications."
				)
				return
			end
			local latest = readConfig()
			latest.client_id = id
			local ok, err = writeConfig(latest)
			if not ok then
				nextCx:toast("error", "Discord RPC: could not save config", err)
				return
			end
			recompute(false)
			nextCx:toast(
				"success",
				"Discord RPC: application ID saved",
				"Running omp sessions pick it up within a few seconds."
			)
		end)
	end,
})
