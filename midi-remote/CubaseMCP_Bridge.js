/**
 * CubaseMCP_Bridge.js - Official Steinberg MIDI Remote API v1 Driver Script
 * Provides silent, background, zero-focus RPC control for Cubase LE 16 via virtual loopback MIDI SysEx.
 *
 * Ports (auto-detected):
 *   Input  (from MCP): CubaseMCP_To_Cubase
 *   Output (to MCP):   CubaseMCP_From_Cubase
 *
 * Install path:
 *   C:\Users\www\Documents\Steinberg\Cubase\MIDI Remote\Driver Scripts\Local\CubaseMCP\Bridge\CubaseMCP_Bridge.js
 */

var midiremote_api = require('midiremote_api_v1')

var deviceDriver = midiremote_api.makeDeviceDriver('CubaseMCP', 'Bridge', 'cubase-mcp')

var midiInput = deviceDriver.mPorts.makeMidiInput('CubaseMCP In')
var midiOutput = deviceDriver.mPorts.makeMidiOutput('CubaseMCP Out')

deviceDriver.makeDetectionUnit().detectPortPair(midiInput, midiOutput)
    .expectInputNameEquals('CubaseMCP_To_Cubase')
    .expectOutputNameEquals('CubaseMCP_From_Cubase')

// Minimal surface element so the mapping page activates cleanly inside Cubase
var surface = deviceDriver.mSurface
var dummyBtn = surface.makeButton(0, 0, 1, 1)
dummyBtn.mSurfaceValue.mMidiBinding
    .setInputPort(midiInput)
    .bindToNote(15, 127)

var page = deviceDriver.mMapping.makePage('MCP Bridge')

var mixDA = page.mHostAccess.makeDirectAccess(page.mHostAccess.mMixConsole)
var transportDA = page.mHostAccess.makeDirectAccess(page.mHostAccess.mTransport)

// Live transport state tracking
var transportState = {
    playing: false,
    recording: false,
    cycle: false,
    metronome: false
}

// Keep surface value binding active so MIDI Remote Engine initializes the page
var dummyVar = surface.makeCustomValueVariable('mcpKeepAlive')
page.makeValueBinding(dummyVar, page.mHostAccess.mTransport.mValue.mCycleActive)

page.mHostAccess.mTransport.mValue.mStart.mOnProcessValueChange = function (activeDevice, activeMapping, value) {
    transportState.playing = (value > 0.5)
}
page.mHostAccess.mTransport.mValue.mStop.mOnProcessValueChange = function (activeDevice, activeMapping, value) {
    if (value > 0.5) {
        transportState.playing = false
        transportState.recording = false
    }
}
page.mHostAccess.mTransport.mValue.mRecord.mOnProcessValueChange = function (activeDevice, activeMapping, value) {
    transportState.recording = (value > 0.5)
}
page.mHostAccess.mTransport.mValue.mCycleActive.mOnProcessValueChange = function (activeDevice, activeMapping, value) {
    transportState.cycle = (value > 0.5)
}
page.mHostAccess.mTransport.mValue.mMetronomeActive.mOnProcessValueChange = function (activeDevice, activeMapping, value) {
    transportState.metronome = (value > 0.5)
}

// DirectAccess verified parameter tags (Cubase LE 16.0.10)
var CH_TAG = {
    NAME: 1024,
    VOLUME: 1025,
    MUTE: 1027,
    SOLO: 1028,
    AUTO_WRITE: 4013,
    AUTO_READ: 4014,
    SELECTED: 4000
}
var PAN_TAG = { LR: 4201 }
var SLOT_TAG = { ON: 4098, BYPASS: 4102, EFFECT_TYPE: 4125 }
var EQ_TAGS = {
    BYPASS: 4204,
    1: { on: 4224, type: 4228, gain: 4232, freq: 4236, q: 4240 },
    2: { on: 4225, type: 4229, gain: 4233, freq: 4237, q: 4241 },
    3: { on: 4226, type: 4230, gain: 4234, freq: 4238, q: 4242 },
    4: { on: 4227, type: 4231, gain: 4235, freq: 4239, q: 4243 }
}
var COMP_TAGS = {
    threshold_db: 4201,
    ratio: 4210,
    attack_ms: 4202,
    release_ms: 4203,
    auto_release: 4215,
    hold_ms: 4204,
    makeup_db: 4205,
    auto_makeup: 4211,
    soft_knee: 4206,
    analysis_pct: 4207,
    dry_mix_pct: 4250,
    bypass: 4216
}
var RW_TAGS = {
    mix_pct: 4201,
    bypass: 4225,
    predelay_ms: 4210,
    reverb_time_sec: 4202,
    diffusion_pct: 4220,
    efficiency_pct: 4208,
    high_level_pct: 4206,
    low_level_pct: 4204
}

// SysEx chunk framing: [0xF0, 0x7D, 0x43, 0x4D, flags, ...asciiJsonBytes, 0xF7]
var MAX_CHUNK_BYTES = 180
var rxBytes = []
var cmdQueue = []
var daActivated = false
var diagLog = []

function pushDiag(msg) {
    diagLog.push(String(msg))
    if (diagLog.length > 20) diagLog.shift()
}

function escapeToAscii(str) {
    var out = ''
    var i, code, hex
    for (i = 0; i < str.length; i++) {
        code = str.charCodeAt(i)
        if (code >= 0x20 && code < 0x80) {
            out += str.charAt(i)
        } else if (code === 0x0A || code === 0x0D || code === 0x09) {
            out += ' '
        } else {
            hex = code.toString(16)
            while (hex.length < 4) hex = '0' + hex
            out += '\\u' + hex
        }
    }
    return out
}

function sendJson(activeDevice, obj) {
    var text = escapeToAscii(JSON.stringify(obj))
    var offset = 0
    var len = text.length
    var take, isFirst, hasMore, flags, msg, i
    while (offset < len) {
        take = len - offset
        if (take > MAX_CHUNK_BYTES) take = MAX_CHUNK_BYTES
        isFirst = (offset === 0)
        hasMore = (offset + take < len)
        flags = (isFirst ? 0x02 : 0x00) | (hasMore ? 0x01 : 0x00)
        msg = [0xF0, 0x7D, 0x43, 0x4D, flags]
        for (i = 0; i < take; i++) {
            msg.push(text.charCodeAt(offset + i) & 0x7F)
        }
        msg.push(0xF7)
        midiOutput.sendMidi(activeDevice, msg)
        offset += take
    }
}

function bytesToAscii(arr) {
    var s = ''
    var i
    for (i = 0; i < arr.length; i++) {
        s += String.fromCharCode(arr[i] & 0x7F)
    }
    return s
}

midiInput.mOnSysex = function (activeDevice, msg) {
    if (!msg || msg.length < 6) return
    if (msg[0] !== 0xF0 || msg[1] !== 0x7D || msg[2] !== 0x43 || msg[3] !== 0x4D) return
    if (msg[msg.length - 1] !== 0xF7) return
    var flags = msg[4]
    if ((flags & 0x02) !== 0) {
        rxBytes = []
    }
    var i
    for (i = 5; i < msg.length - 1; i++) {
        rxBytes.push(msg[i])
    }
    if ((flags & 0x01) === 0) {
        var jsonText = bytesToAscii(rxBytes)
        rxBytes = []
        try {
            var parsed = JSON.parse(jsonText)
            if (parsed && parsed.op) {
                cmdQueue.push(parsed)
            }
        } catch (err) {
            pushDiag('JSON_PARSE_ERR:' + err)
        }
    }
}

function ensureDA(activeMapping) {
    if (!daActivated && activeMapping) {
        try {
            mixDA.activate(activeMapping)
            transportDA.activate(activeMapping)
            daActivated = true
            pushDiag('DA_ACTIVATED')
        } catch (e) {
            pushDiag('DA_ACTIVATE_ERR:' + e)
        }
    }
}

page.mOnActivate = function (activeDevice, activeMapping) {
    daActivated = false
    ensureDA(activeMapping)
}

page.mOnDeactivate = function (activeDevice, activeMapping) {
    try {
        if (daActivated) {
            mixDA.deactivate(activeMapping)
            transportDA.deactivate(activeMapping)
        }
    } catch (e) {}
    daActivated = false
}

function safeCall(fn, fallback) {
    try { return fn() } catch (e) { return fallback }
}

function getDA(domain) {
    return domain === 'transport' ? transportDA : mixDA
}

function parseNum(str) {
    if (str === null || str === undefined) return null
    var s = String(str).replace(/\u2212/g, '-').replace(/,/g, '').trim()
    if (s === '-oo' || s.toLowerCase() === '-inf' || s === '-\u221e') return -120
    var m = s.match(/[-+]?\d+(?:\.\d+)?/)
    return m ? Number(m[0]) : null
}

function getAudioChannels(activeMapping) {
    safeCall(function () { mixDA.update(activeMapping) }, null)
    var baseId = safeCall(function () { return mixDA.getBaseObjectID(activeMapping) }, 0)
    var n = safeCall(function () { return mixDA.getNumberOfChildObjects(activeMapping, baseId) }, 0)
    var seen = {}
    var list = []
    var i, cid, tname
    for (i = 0; i < n; i++) {
        cid = safeCall(function () { return mixDA.getChildObjectID(activeMapping, baseId, i) }, 0)
        if (!cid || seen[cid]) continue
        seen[cid] = true
        tname = safeCall(function () { return mixDA.getObjectTypeName(activeMapping, cid) }, '')
        if (tname === 'AudioChannel') {
            list.push({
                id: cid,
                index: list.length + 1,
                name: safeCall(function () { return mixDA.getObjectTitle(activeMapping, cid) }, ''),
                uname: safeCall(function () { return mixDA.getObjectUniqueName(activeMapping, cid) }, ''),
                uid: safeCall(function () { return mixDA.getObjectUniqueIDString(activeMapping, cid) }, '')
            })
        }
    }
    return list
}

function findChannel(activeMapping, target) {
    var list = getAudioChannels(activeMapping)
    var i
    if (target.object_id) {
        for (i = 0; i < list.length; i++) if (list[i].id === target.object_id) return list[i]
    }
    if (target.track_index) {
        for (i = 0; i < list.length; i++) if (list[i].index === Number(target.track_index)) return list[i]
    }
    if (target.track_name) {
        for (i = 0; i < list.length; i++) if (list[i].name === String(target.track_name)) return list[i]
    }
    return null
}

function findChildByType(activeMapping, parentId, typeName) {
    var n = safeCall(function () { return mixDA.getNumberOfChildObjects(activeMapping, parentId) }, 0)
    var i, cid, t
    for (i = 0; i < n; i++) {
        cid = safeCall(function () { return mixDA.getChildObjectID(activeMapping, parentId, i) }, 0)
        if (!cid) continue
        t = safeCall(function () { return mixDA.getObjectTypeName(activeMapping, cid) }, '')
        if (t === typeName) return cid
    }
    return 0
}

function readChannelSummary(activeMapping, ch) {
    var panId = findChildByType(activeMapping, ch.id, 'Panner')
    var panVal = panId ? safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, panId, PAN_TAG.LR) }, 0.5) : 0.5
    var volDisp = safeCall(function () { return mixDA.getParameterDisplayValue(activeMapping, ch.id, CH_TAG.VOLUME) }, '0.00')
    var muteVal = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, ch.id, CH_TAG.MUTE) }, 0)
    var soloVal = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, ch.id, CH_TAG.SOLO) }, 0)
    var readVal = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, ch.id, CH_TAG.AUTO_READ) }, 0)
    var writeVal = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, ch.id, CH_TAG.AUTO_WRITE) }, 0)
    var selVal = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, ch.id, CH_TAG.SELECTED) }, 0)
    return {
        index: ch.index,
        name: ch.name,
        track_type: 'audio',
        da_object_id: ch.id,
        da_uid: ch.uid,
        volume_db: parseNum(volDisp),
        volume_display: volDisp,
        pan_pct: Math.round((panVal - 0.5) * 2000) / 10,
        mute: muteVal > 0.5,
        solo: soloVal > 0.5,
        auto_read: readVal > 0.5,
        auto_write: writeVal > 0.5,
        selected: selVal > 0.5
    }
}

function readChannelSlots(activeMapping, chId) {
    var devices = []
    var groups = [
        { type: 'Inserts', kind: 'insert' },
        { type: 'Strips', kind: 'channel_strip' }
    ]
    var gi, grpId, nSlots, si, slotId, effType, onVal, bypVal, slotTitle, pluginId, kind, slotIdx
    for (gi = 0; gi < groups.length; gi++) {
        grpId = findChildByType(activeMapping, chId, groups[gi].type)
        if (!grpId) continue
        nSlots = safeCall(function () { return mixDA.getNumberOfChildObjects(activeMapping, grpId) }, 0)
        for (si = 0; si < nSlots; si++) {
            slotId = safeCall(function () { return mixDA.getChildObjectID(activeMapping, grpId, si) }, 0)
            if (!slotId) continue
            effType = safeCall(function () { return mixDA.getParameterDisplayValue(activeMapping, slotId, SLOT_TAG.EFFECT_TYPE) }, '')
            if (!effType || effType === '\u65e0\u6548\u679c' || effType === 'No Effect') continue
            onVal = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, slotId, SLOT_TAG.ON) }, 0)
            bypVal = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, slotId, SLOT_TAG.BYPASS) }, 0)
            slotTitle = safeCall(function () { return mixDA.getObjectTitle(activeMapping, slotId) }, String(si + 1))
            slotIdx = parseNum(slotTitle) || (si + 1)
            pluginId = safeCall(function () { return mixDA.getChildObjectID(activeMapping, slotId, 0) }, 0)
            kind = (groups[gi].kind === 'channel_strip' && effType === 'EQ') ? 'channel_eq' : groups[gi].kind
            devices.push({
                slot_kind: kind,
                slot_index: slotIdx,
                slot_object_id: slotId,
                plugin_object_id: pluginId,
                plugin_name: effType,
                enabled: onVal > 0.5,
                bypassed: bypVal > 0.5
            })
        }
    }
    return devices
}

function readEqBands(activeMapping, eqObjId) {
    var bands = []
    var b, t, gDisp, fDisp, qDisp, onVal, typeDisp
    for (b = 1; b <= 4; b++) {
        t = EQ_TAGS[b]
        onVal = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, eqObjId, t.on) }, 0)
        typeDisp = safeCall(function () { return mixDA.getParameterDisplayValue(activeMapping, eqObjId, t.type) }, '')
        gDisp = safeCall(function () { return mixDA.getParameterDisplayValue(activeMapping, eqObjId, t.gain) }, '0.0')
        fDisp = safeCall(function () { return mixDA.getParameterDisplayValue(activeMapping, eqObjId, t.freq) }, '100')
        qDisp = safeCall(function () { return mixDA.getParameterDisplayValue(activeMapping, eqObjId, t.q) }, '1.0')
        bands.push({
            band: b,
            filter_type: typeDisp,
            freq_hz: parseNum(fDisp),
            gain_db: parseNum(gDisp),
            q_factor: parseNum(qDisp),
            enabled: onVal > 0.5
        })
    }
    return bands
}

function readParamMap(activeMapping, objId, map, boolKeys) {
    var out = {}
    var k, tag, disp, val
    for (k in map) {
        if (!map.hasOwnProperty(k)) continue
        tag = map[k]
        if (boolKeys[k]) {
            val = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, objId, tag) }, 0)
            out[k] = val > 0.5
        } else {
            disp = safeCall(function () { return mixDA.getParameterDisplayValue(activeMapping, objId, tag) }, '')
            out[k] = parseNum(disp)
        }
    }
    return out
}

function findSlotContainer(activeMapping, chId, slotKind) {
    var typeName = (slotKind === 'insert') ? 'Inserts' : 'Strips'
    return findChildByType(activeMapping, chId, typeName)
}

function findPluginDevice(activeMapping, chId, slotKind, pluginName) {
    var devs = readChannelSlots(activeMapping, chId)
    var i
    for (i = 0; i < devs.length; i++) {
        if (devs[i].slot_kind === slotKind && (!pluginName || devs[i].plugin_name === pluginName)) {
            return devs[i]
        }
    }
    return null
}

function dumpNode(da, activeMapping, objId, depth, maxDepth, includeParams) {
    var node = {
        id: objId,
        title: safeCall(function () { return da.getObjectTitle(activeMapping, objId) }, ''),
        type: safeCall(function () { return da.getObjectTypeName(activeMapping, objId) }, ''),
        uname: safeCall(function () { return da.getObjectUniqueName(activeMapping, objId) }, ''),
        uid: safeCall(function () { return da.getObjectUniqueIDString(activeMapping, objId) }, '')
    }
    var nParams = safeCall(function () { return da.getNumberOfParameters(activeMapping, objId) }, 0)
    node.param_count = nParams
    if (includeParams && nParams > 0) {
        var params = []
        var pi, tag, cap
        cap = nParams > 40 ? 40 : nParams
        for (pi = 0; pi < cap; pi++) {
            tag = safeCall(function () { return da.getParameterTagByIndex(activeMapping, objId, pi) }, -1)
            if (tag >= 0) {
                params.push({
                    tag: tag,
                    title: safeCall(function () { return da.getParameterTitle(activeMapping, objId, tag, 48) }, ''),
                    disp: safeCall(function () { return da.getParameterDisplayValue(activeMapping, objId, tag) }, ''),
                    unit: safeCall(function () { return da.getParameterDisplayUnits(activeMapping, objId, tag) }, ''),
                    val: safeCall(function () { return Math.round(da.getParameterProcessValue(activeMapping, objId, tag) * 100000) / 100000 }, null)
                })
            }
        }
        node.params = params
    }
    var nKids = safeCall(function () { return da.getNumberOfChildObjects(activeMapping, objId) }, 0)
    node.child_count = nKids
    if (depth < maxDepth && nKids > 0) {
        var kids = []
        var ki, kidId, capK
        capK = nKids > 24 ? 24 : nKids
        for (ki = 0; ki < capK; ki++) {
            kidId = safeCall(function () { return da.getChildObjectID(activeMapping, objId, ki) }, 0)
            if (kidId > 0) {
                kids.push(dumpNode(da, activeMapping, kidId, depth + 1, maxDepth, includeParams))
            }
        }
        node.children = kids
    }
    return node
}

var COMP_BOOL_KEYS = { auto_release: true, auto_makeup: true, soft_knee: true, bypass: true }
var RW_BOOL_KEYS = { bypass: true }

function handleCommand(activeDevice, activeMapping, req) {
    var op = req.op
    var args = req.args || {}
    var domain = args.domain || 'mix'
    var da = getDA(domain)

    ensureDA(activeMapping)

    if (op === 'ping') {
        return {
            ok: true,
            data: {
                pong: true,
                app_name: safeCall(function () { return midiremote_api.mDefaults.getAppName() }, 'Cubase'),
                app_version: safeCall(function () { return midiremote_api.mDefaults.mAppVersion.getVersionString() }, ''),
                da_activated: daActivated,
                transport: transportState,
                mix_base_id: safeCall(function () { return mixDA.getBaseObjectID(activeMapping) }, 0),
                transport_base_id: safeCall(function () { return transportDA.getBaseObjectID(activeMapping) }, 0)
            }
        }
    }

    if (op === 'status') {
        var stateStr = transportState.recording ? 'recording' : (transportState.playing ? 'playing' : 'stopped')
        return {
            ok: true,
            data: {
                app_name: safeCall(function () { return midiremote_api.mDefaults.getAppName() }, 'Cubase'),
                app_version: safeCall(function () { return midiremote_api.mDefaults.mAppVersion.getVersionString() }, ''),
                da_activated: daActivated,
                transport_state: stateStr,
                transport: transportState,
                insert_slots: safeCall(function () { return midiremote_api.mDefaults.getNumberOfInsertEffectSlots() }, 0),
                strip_slots: safeCall(function () { return midiremote_api.mDefaults.getNumberOfStripEffectSlots() }, 0),
                diag: diagLog
            }
        }
    }

    if (op === 'tracks_list') {
        var chans = getAudioChannels(activeMapping)
        var out = []
        var i, s
        for (i = 0; i < chans.length; i++) {
            s = readChannelSummary(activeMapping, chans[i])
            s.devices = readChannelSlots(activeMapping, chans[i].id)
            out.push(s)
        }
        return { ok: true, data: { track_count: out.length, tracks: out } }
    }

    if (op === 'track_set') {
        var ch = findChannel(activeMapping, args)
        if (!ch) return { ok: false, error: 'TRACK_NOT_FOUND' }
        var before = readChannelSummary(activeMapping, ch)
        if (args.volume_db !== undefined && args.volume_db !== null) {
            mixDA.setParameterDisplayValue(activeMapping, ch.id, CH_TAG.VOLUME, Number(args.volume_db).toFixed(2))
        }
        if (args.pan_pct !== undefined && args.pan_pct !== null) {
            var panId = findChildByType(activeMapping, ch.id, 'Panner')
            if (panId) {
                var normPan = Math.max(0, Math.min(1, 0.5 + Number(args.pan_pct) / 200.0))
                mixDA.setParameterProcessValue(activeMapping, panId, PAN_TAG.LR, normPan)
            }
        }
        if (args.mute !== undefined && args.mute !== null) {
            mixDA.setParameterProcessValue(activeMapping, ch.id, CH_TAG.MUTE, args.mute ? 1.0 : 0.0)
        }
        if (args.solo !== undefined && args.solo !== null) {
            mixDA.setParameterProcessValue(activeMapping, ch.id, CH_TAG.SOLO, args.solo ? 1.0 : 0.0)
        }
        if (args.auto_read !== undefined && args.auto_read !== null) {
            mixDA.setParameterProcessValue(activeMapping, ch.id, CH_TAG.AUTO_READ, args.auto_read ? 1.0 : 0.0)
        }
        if (args.auto_write !== undefined && args.auto_write !== null) {
            mixDA.setParameterProcessValue(activeMapping, ch.id, CH_TAG.AUTO_WRITE, args.auto_write ? 1.0 : 0.0)
        }
        var after = readChannelSummary(activeMapping, ch)
        return { ok: true, data: { before: before, after: after } }
    }

    if (op === 'channel_eq_get') {
        var chE = findChannel(activeMapping, args)
        if (!chE) return { ok: false, error: 'TRACK_NOT_FOUND' }
        var eqDev = findPluginDevice(activeMapping, chE.id, 'channel_eq', 'EQ')
        if (!eqDev || !eqDev.plugin_object_id) return { ok: false, error: 'EQ_NOT_FOUND' }
        return {
            ok: true,
            data: {
                track: chE.name,
                bypassed: eqDev.bypassed,
                bands: readEqBands(activeMapping, eqDev.plugin_object_id)
            }
        }
    }

    if (op === 'channel_eq_set') {
        var chES = findChannel(activeMapping, args)
        if (!chES) return { ok: false, error: 'TRACK_NOT_FOUND' }
        var eqDevS = findPluginDevice(activeMapping, chES.id, 'channel_eq', 'EQ')
        if (!eqDevS || !eqDevS.plugin_object_id) return { ok: false, error: 'EQ_NOT_FOUND' }
        var eqId = eqDevS.plugin_object_id
        var beforeBands = readEqBands(activeMapping, eqId)
        var updates = args.bands || []
        var ui, upd, bt
        for (ui = 0; ui < updates.length; ui++) {
            upd = updates[ui]
            bt = EQ_TAGS[upd.band]
            if (!bt) continue
            if (upd.enabled !== undefined && upd.enabled !== null) {
                mixDA.setParameterProcessValue(activeMapping, eqId, bt.on, upd.enabled ? 1.0 : 0.0)
            }
            if (upd.gain_db !== undefined && upd.gain_db !== null) {
                mixDA.setParameterDisplayValue(activeMapping, eqId, bt.gain, Number(upd.gain_db).toFixed(1))
            }
            if (upd.freq_hz !== undefined && upd.freq_hz !== null) {
                mixDA.setParameterDisplayValue(activeMapping, eqId, bt.freq, String(Math.round(Number(upd.freq_hz))))
            }
            if (upd.q_factor !== undefined && upd.q_factor !== null) {
                mixDA.setParameterDisplayValue(activeMapping, eqId, bt.q, Number(upd.q_factor).toFixed(1))
            }
        }
        var afterBands = readEqBands(activeMapping, eqId)
        return { ok: true, data: { track: chES.name, before_bands: beforeBands, after_bands: afterBands } }
    }

    if (op === 'fx_list') {
        var chF = findChannel(activeMapping, args)
        if (!chF) return { ok: false, error: 'TRACK_NOT_FOUND' }
        var devs = readChannelSlots(activeMapping, chF.id)
        var di, d
        for (di = 0; di < devs.length; di++) {
            d = devs[di]
            if (d.plugin_name === 'Standard Compressor' && d.plugin_object_id) {
                d.params = readParamMap(activeMapping, d.plugin_object_id, COMP_TAGS, COMP_BOOL_KEYS)
            } else if (d.plugin_name === 'RoomWorks SE' && d.plugin_object_id) {
                d.params = readParamMap(activeMapping, d.plugin_object_id, RW_TAGS, RW_BOOL_KEYS)
            }
        }
        return { ok: true, data: { track: chF.name, devices: devs } }
    }

    if (op === 'fx_add') {
        var chA = findChannel(activeMapping, args)
        if (!chA) return { ok: false, error: 'TRACK_NOT_FOUND' }
        var slotKind = args.slot_kind
        var pluginName = args.plugin_name
        var wantIdx = args.slot_index ? Number(args.slot_index) : 1
        var beforeDevs = readChannelSlots(activeMapping, chA.id)

        if (slotKind === 'channel_strip' && pluginName === 'Standard Compressor') {
            var existingComp = findPluginDevice(activeMapping, chA.id, 'channel_strip', 'Standard Compressor')
            if (existingComp) {
                mixDA.setParameterProcessValue(activeMapping, existingComp.slot_object_id, SLOT_TAG.ON, 1.0)
                mixDA.setParameterProcessValue(activeMapping, existingComp.slot_object_id, SLOT_TAG.BYPASS, 0.0)
                return { ok: true, data: { before: beforeDevs, device: findPluginDevice(activeMapping, chA.id, 'channel_strip', 'Standard Compressor') } }
            }
            var stripGrp = findSlotContainer(activeMapping, chA.id, 'channel_strip')
            var stripSlot = safeCall(function () { return mixDA.getChildObjectID(activeMapping, stripGrp, 0) }, 0)
            if (!stripSlot) return { ok: false, error: 'STRIP_SLOT_NOT_FOUND' }
            var compUid = findPluginUid(activeMapping, stripSlot, 'Standard Compressor')
            if (!compUid) return { ok: false, error: 'PLUGIN_UID_NOT_FOUND: Standard Compressor' }
            mixDA.mPluginManager.trySetSlotPlugin(activeMapping, stripSlot, compUid, true)
            mixDA.setParameterProcessValue(activeMapping, stripSlot, SLOT_TAG.ON, 1.0)
            return { ok: true, data: { before: beforeDevs, device: findPluginDevice(activeMapping, chA.id, 'channel_strip', 'Standard Compressor') } }
        }

        if (slotKind === 'insert') {
            var insGrp = findSlotContainer(activeMapping, chA.id, 'insert')
            if (!insGrp) return { ok: false, error: 'INSERTS_NOT_FOUND' }
            var targetSlot = safeCall(function () { return mixDA.getChildObjectID(activeMapping, insGrp, wantIdx - 1) }, 0)
            if (!targetSlot) return { ok: false, error: 'INSERT_SLOT_NOT_FOUND' }
            var curEff = safeCall(function () { return mixDA.getParameterDisplayValue(activeMapping, targetSlot, SLOT_TAG.EFFECT_TYPE) }, '')
            if (curEff && curEff !== '\u65e0\u6548\u679c' && curEff !== 'No Effect') {
                return { ok: false, error: 'SLOT_OCCUPIED: ' + curEff }
            }
            var pUid = findPluginUid(activeMapping, targetSlot, pluginName)
            if (!pUid) return { ok: false, error: 'UNSUPPORTED_PLUGIN: ' + pluginName }
            var loaded = mixDA.mPluginManager.trySetSlotPlugin(activeMapping, targetSlot, pUid, true)
            if (!loaded) return { ok: false, error: 'TRY_SET_SLOT_PLUGIN_FAILED' }
            mixDA.setParameterProcessValue(activeMapping, targetSlot, SLOT_TAG.ON, 1.0)
            return { ok: true, data: { before: beforeDevs, device: findPluginDevice(activeMapping, chA.id, 'insert', pluginName) } }
        }
        return { ok: false, error: 'UNSUPPORTED_SLOT_KIND: ' + slotKind }
    }

    if (op === 'fx_set') {
        var chS = findChannel(activeMapping, args)
        if (!chS) return { ok: false, error: 'TRACK_NOT_FOUND' }
        var devS = findPluginDevice(activeMapping, chS.id, args.slot_kind, args.plugin_name)
        if (!devS || !devS.plugin_object_id) return { ok: false, error: 'PLUGIN_NOT_FOUND' }
        var map = null
        var boolKeys = {}
        if (args.plugin_name === 'Standard Compressor') { map = COMP_TAGS; boolKeys = COMP_BOOL_KEYS }
        else if (args.plugin_name === 'RoomWorks SE') { map = RW_TAGS; boolKeys = RW_BOOL_KEYS }
        else return { ok: false, error: 'UNSUPPORTED_PLUGIN: ' + args.plugin_name }

        var pObjId = devS.plugin_object_id
        var beforeP = readParamMap(activeMapping, pObjId, map, boolKeys)
        var reqParams = args.params || {}
        var pk, pTag, pv
        for (pk in reqParams) {
            if (!reqParams.hasOwnProperty(pk) || !map.hasOwnProperty(pk)) continue
            pTag = map[pk]
            pv = reqParams[pk]
            if (boolKeys[pk]) {
                mixDA.setParameterProcessValue(activeMapping, pObjId, pTag, pv ? 1.0 : 0.0)
            } else {
                mixDA.setParameterDisplayValue(activeMapping, pObjId, pTag, String(pv))
            }
        }
        var afterP = readParamMap(activeMapping, pObjId, map, boolKeys)
        return { ok: true, data: { before: beforeP, after: afterP } }
    }

    if (op === 'fx_bypass') {
        var chB = findChannel(activeMapping, args)
        if (!chB) return { ok: false, error: 'TRACK_NOT_FOUND' }
        var devB = findPluginDevice(activeMapping, chB.id, args.slot_kind, args.plugin_name)
        if (!devB) return { ok: false, error: 'PLUGIN_NOT_FOUND' }
        var beforeB = devB.bypassed
        var wantB = args.bypassed ? 1.0 : 0.0
        mixDA.setParameterProcessValue(activeMapping, devB.slot_object_id, SLOT_TAG.BYPASS, wantB)
        var afterB = safeCall(function () { return mixDA.getParameterProcessValue(activeMapping, devB.slot_object_id, SLOT_TAG.BYPASS) }, 0) > 0.5
        return { ok: true, data: { before_bypassed: beforeB, after_bypassed: afterB, slot_object_id: devB.slot_object_id } }
    }

    if (op === 'transport_set') {
        var tAction = args.action
        var tBase = transportDA.getBaseObjectID(activeMapping)
        var tn = safeCall(function () { return transportDA.getNumberOfParameters(activeMapping, tBase) }, 0)
        return { ok: true, data: { action: tAction, note: 'use transport_param_set if needed', param_count: tn, transport_state: transportState } }
    }

    if (op === 'dump_tree') {
        safeCall(function () { da.update(activeMapping) }, null)
        var startId = args.object_id || safeCall(function () { return da.getBaseObjectID(activeMapping) }, 0)
        var maxDepth = (args.max_depth !== undefined) ? args.max_depth : 2
        var includeParams = Boolean(args.include_params)
        if (!startId) return { ok: false, error: 'NO_BASE_OBJECT_ID' }
        return { ok: true, data: dumpNode(da, activeMapping, startId, 0, maxDepth, includeParams) }
    }

    if (op === 'get_object_params') {
        safeCall(function () { da.update(activeMapping) }, null)
        var objId = args.object_id
        if (!objId) return { ok: false, error: 'MISSING_OBJECT_ID' }
        var nParams = safeCall(function () { return da.getNumberOfParameters(activeMapping, objId) }, 0)
        var offset = args.offset || 0
        var limit = args.limit || 25
        var end = offset + limit
        if (end > nParams) end = nParams
        var items = []
        var pi, tag
        for (pi = offset; pi < end; pi++) {
            tag = safeCall(function () { return da.getParameterTagByIndex(activeMapping, objId, pi) }, -1)
            if (tag >= 0) {
                items.push({
                    tag: tag,
                    title: safeCall(function () { return da.getParameterTitle(activeMapping, objId, tag, 48) }, ''),
                    disp: safeCall(function () { return da.getParameterDisplayValue(activeMapping, objId, tag) }, ''),
                    unit: safeCall(function () { return da.getParameterDisplayUnits(activeMapping, objId, tag) }, ''),
                    val: safeCall(function () { return da.getParameterProcessValue(activeMapping, objId, tag) }, null),
                    ptype: safeCall(function () { return da.getParameterProcessValueType(activeMapping, objId, tag) }, '')
                })
            }
        }
        return {
            ok: true,
            data: {
                object_id: objId,
                title: safeCall(function () { return da.getObjectTitle(activeMapping, objId) }, ''),
                type: safeCall(function () { return da.getObjectTypeName(activeMapping, objId) }, ''),
                total: nParams,
                offset: offset,
                params: items
            }
        }
    }

    if (op === 'set_param') {
        var oId = args.object_id
        var pTag = args.tag
        if (!oId || pTag === undefined || pTag === null) return { ok: false, error: 'MISSING_OBJECT_OR_TAG' }
        var beforeDisp = safeCall(function () { return da.getParameterDisplayValue(activeMapping, oId, pTag) }, '')
        var beforeVal = safeCall(function () { return da.getParameterProcessValue(activeMapping, oId, pTag) }, null)
        if (args.display_value !== undefined && args.display_value !== null) {
            da.setParameterDisplayValue(activeMapping, oId, pTag, String(args.display_value))
        } else if (args.plain_value !== undefined && args.plain_value !== null) {
            var norm = da.convertParameterPlainToProcessValue(activeMapping, oId, pTag, Number(args.plain_value))
            da.setParameterProcessValue(activeMapping, oId, pTag, norm)
        } else if (args.value !== undefined && args.value !== null) {
            da.setParameterProcessValue(activeMapping, oId, pTag, Number(args.value))
        } else {
            return { ok: false, error: 'MISSING_VALUE' }
        }
        return {
            ok: true,
            data: {
                object_id: oId,
                tag: pTag,
                title: safeCall(function () { return da.getParameterTitle(activeMapping, oId, pTag, 48) }, ''),
                before_disp: beforeDisp,
                before_val: beforeVal,
                after_disp: safeCall(function () { return da.getParameterDisplayValue(activeMapping, oId, pTag) }, ''),
                after_val: safeCall(function () { return da.getParameterProcessValue(activeMapping, oId, pTag) }, null),
                unit: safeCall(function () { return da.getParameterDisplayUnits(activeMapping, oId, pTag) }, '')
            }
        }
    }

    if (op === 'list_slot_plugins') {
        var slotId = args.slot_id
        if (!slotId) return { ok: false, error: 'MISSING_SLOT_ID' }
        var pm = da.mPluginManager
        if (!pm) return { ok: false, error: 'NO_PLUGIN_MANAGER' }
        var nCols = safeCall(function () { return pm.getNumberOfPluginCollections(activeMapping, slotId) }, 0)
        var filter = args.filter ? String(args.filter).toLowerCase() : ''
        var found = []
        var ci, col, ei, e
        for (ci = 0; ci < nCols; ci++) {
            col = safeCall(function () { return pm.getPluginCollectionByIndex(activeMapping, slotId, ci) }, null)
            if (col && col.mEntries) {
                for (ei = 0; ei < col.mEntries.length; ei++) {
                    e = col.mEntries[ei]
                    if (!filter || String(e.mPluginName || '').toLowerCase().indexOf(filter) >= 0) {
                        found.push({ name: e.mPluginName, uid: e.mPluginUID, vendor: e.mPluginVendor })
                        if (found.length >= 20) break
                    }
                }
            }
            if (found.length >= 20) break
        }
        return { ok: true, data: { slot_id: slotId, collections: nCols, matches: found } }
    }

    if (op === 'set_slot_plugin') {
        var sId = args.slot_id
        var pUid = args.plugin_uid
        if (!sId || !pUid) return { ok: false, error: 'MISSING_SLOT_OR_UID' }
        var okSet = da.mPluginManager.trySetSlotPlugin(activeMapping, sId, String(pUid), true)
        return { ok: Boolean(okSet), data: { slot_id: sId, plugin_uid: pUid, applied: Boolean(okSet) } }
    }

    return { ok: false, error: 'UNKNOWN_OP: ' + op }
}

function findPluginUid(activeMapping, slotId, targetName) {
    var pm = mixDA.mPluginManager
    if (!pm) return null
    var nCols = safeCall(function () { return pm.getNumberOfPluginCollections(activeMapping, slotId) }, 0)
    var want = String(targetName).toLowerCase()
    var ci, col, ei, e
    for (ci = 0; ci < nCols; ci++) {
        col = safeCall(function () { return pm.getPluginCollectionByIndex(activeMapping, slotId, ci) }, null)
        if (col && col.mEntries) {
            for (ei = 0; ei < col.mEntries.length; ei++) {
                e = col.mEntries[ei]
                if (String(e.mPluginName || '').toLowerCase() === want) {
                    return e.mPluginUID
                }
            }
        }
    }
    return null
}

page.mOnIdle = function (activeDevice, activeMapping) {
    if (cmdQueue.length === 0) return
    var req = cmdQueue.shift()
    var resp
    try {
        var res = handleCommand(activeDevice, activeMapping, req)
        resp = { id: req.id, ok: res.ok, data: res.data, error: res.error }
    } catch (err) {
        resp = { id: req.id, ok: false, error: String(err && err.message ? err.message : err) }
    }
    try {
        sendJson(activeDevice, resp)
    } catch (e) {
        pushDiag('SEND_ERR:' + e)
    }
}
