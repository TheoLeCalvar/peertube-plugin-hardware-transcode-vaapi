/**
 * Test harness: loads a fresh copy of the built plugin (dist/main.js, what is published) and
 * registers it against fake PeerTube managers.
 *
 * Mocked:
 * - settingsManager: in-memory store, getSetting() falls back to the registered default only once the
 *   setting is registered, like PeerTube (PluginModel.getSetting)
 * - transcodingManager: records the profiles and encoder priorities
 * - fs/promises readFile: answers the /sys/class/drm/<node>/device/vendor reads
 * - child_process spawn: fake ffmpeg for the hardware decode probe
 */
import type { TestContext } from 'node:test'
import type { EncoderOptions, EncoderOptionsBuilder, EncoderOptionsBuilderParams, RegisterServerSettingOptions, SettingValue } from '@peertube/peertube-types'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { basename } from 'node:path'

const require = createRequire(import.meta.url)
const PLUGIN_PATH = require.resolve('../../dist/main.js')
// the plugin requires these through CommonJS, patching the module objects is enough
const fsPromises = require('fs/promises')
const childProcess = require('child_process')
const realSpawn = childProcess.spawn
const realReadFile = fsPromises.readFile

export const VENDOR_INTEL = '0x8086'
export const VENDOR_AMD = '0x1002'
export const VENDOR_NVIDIA = '0x10de'

export type BackendName = 'vaapi' | 'nvenc'
export const ENCODERS: Record<BackendName, string> = { vaapi: 'h264_vaapi', nvenc: 'h264_nvenc' }

/**
 * Result of the fake hardware decode probe: ffmpeg exit code, null when killed, 'error' when it cannot start,
 * 'hang' to never exit until killed (timeout)
 */
export type ProbeResult = number | null | 'error' | 'hang'

export interface LoadOptions {
    /** settings stored in the PeerTube database, as PeerTube returns them */
    storedSettings?: Record<string, SettingValue>
    /** PCI vendor per DRM render node basename, e.g. { renderD128: VENDOR_INTEL }. Missing node: unreadable sysfs file */
    vendors?: Record<string, string>
    /** behavior of the fake ffmpeg used to test hardware decode */
    probe?: (args: string[]) => ProbeResult
    /** false: read the real sysfs and run the real ffmpeg (GPU tests) */
    mockSystem?: boolean
}

export interface SpawnCall {
    command: string
    args: string[]
    process: ReturnType<typeof fakeFfmpeg> & { exitCode?: number | null }
}

export interface LoadedPlugin {
    plugin: { register: Function, unregister: Function }
    stored: Record<string, SettingValue>
    registeredSettings: RegisterServerSettingOptions[]
    setSettingCalls: [string, SettingValue][]
    vodProfiles: Map<string, EncoderOptionsBuilder>
    liveProfiles: Map<string, EncoderOptionsBuilder>
    vodPriorities: [string, string, number][]
    livePriorities: [string, string, number][]
    removeAllCalls: number
    spawnCalls: SpawnCall[]
    vendorReads: string[]
    logs: { level: string, message: string }[]
    /** simulate the admin saving new settings: update the store and run the onSettingsChange callbacks */
    changeSettings(settings: Record<string, SettingValue>): Promise<void>
    vod(backend: BackendName, params?: Partial<EncoderOptionsBuilderParams>): Promise<EncoderOptions>
    live(backend: BackendName, params?: Partial<EncoderOptionsBuilderParams>): Promise<EncoderOptions>
}

export function videoProbe(stream: Record<string, unknown> = {}) {
    return {
        streams: [
            { index: 0, codec_type: 'audio', codec_name: 'aac' },
            { index: 1, codec_type: 'video', codec_name: 'h264', profile: 'High', pix_fmt: 'yuv420p', width: 1920, height: 1080, ...stream }
        ],
        format: {},
        chapters: []
    } as unknown as EncoderOptionsBuilderParams['inputProbe']
}

export function builderParams(params: Partial<EncoderOptionsBuilderParams> = {}): EncoderOptionsBuilderParams {
    return {
        input: '/data/videos/input.mp4',
        inputProbe: videoProbe(),
        canCopyAudio: false,
        canCopyVideo: false,
        resolution: 720,
        fps: 30,
        inputBitrate: 100_000_000,
        inputRatio: 16 / 9,
        streamNum: undefined,
        ...params
    } as EncoderOptionsBuilderParams
}

function fakeFfmpeg(result: ProbeResult) {
    const process = new EventEmitter() as EventEmitter & { stderr: EventEmitter, kill: (signal?: string) => void, killedWith?: string }
    process.stderr = new EventEmitter()
    process.kill = signal => {
        process.killedWith = signal
        setImmediate(() => process.emit('close', null, signal))
    }
    if (result === 'hang') return process
    setImmediate(() => {
        if (result === 'error') {
            process.emit('error', new Error('spawn ffmpeg ENOENT'))
            return
        }
        if (result !== 0) process.stderr.emit('data', 'Impossible to convert between the formats')
        process.emit('close', result)
    })
    return process
}

interface SystemMock {
    vendors: Record<string, string>
    probe: (args: string[]) => ProbeResult
    mockSystem: boolean
    vendorReads: string[]
    spawnCalls: SpawnCall[]
}

// One set of mocks per test, configured by its last loadPlugin() call. Mocking the same method several
// times in a test nests the mocks, and restoring them can leave a fake in place for the next tests.
const systemMocks = new WeakMap<TestContext, SystemMock>()

function mockSystemCalls(t: TestContext, config: SystemMock) {
    let mock = systemMocks.get(t)
    if (mock) {
        Object.assign(mock, config)
        return
    }
    assert.equal(childProcess.spawn, realSpawn, 'child_process.spawn is still mocked by a previous test')
    assert.equal(fsPromises.readFile, realReadFile, 'fs/promises readFile is still mocked by a previous test')
    mock = config
    systemMocks.set(t, mock)
    const current = mock

    t.mock.method(fsPromises, 'readFile', async (path: string, ...rest: unknown[]) => {
        if (!current.mockSystem) return realReadFile(path, ...rest)
        current.vendorReads.push(path)
        const match = /^\/sys\/class\/drm\/([^/]+)\/device\/vendor$/.exec(path)
        if (match && current.vendors[match[1]] !== undefined) return `${current.vendors[match[1]]}\n`
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT' })
    })

    t.mock.method(childProcess, 'spawn', (command: string, args: string[], options: object) => {
        // real mode: run the real ffmpeg, only record the calls
        const process = current.mockSystem ? fakeFfmpeg(current.probe(args)) : realSpawn(command, args, options)
        current.spawnCalls.push({ command, args, process })
        return process
    })
}

export async function loadPlugin(t: TestContext, options: LoadOptions = {}): Promise<LoadedPlugin> {
    const { vendors = {}, probe = () => 0, mockSystem = true } = options

    delete require.cache[PLUGIN_PATH]

    const vendorReads: string[] = []
    const spawnCalls: SpawnCall[] = []
    mockSystemCalls(t, { vendors, probe, mockSystem, vendorReads, spawnCalls })

    const plugin = require(PLUGIN_PATH)

    const stored: Record<string, SettingValue> = { ...options.storedSettings }
    const registeredSettings: RegisterServerSettingOptions[] = []
    const setSettingCalls: [string, SettingValue][] = []
    const settingsChangeCallbacks: ((settings: Record<string, SettingValue>) => Promise<unknown> | unknown)[] = []
    const logs: { level: string, message: string }[] = []

    const getSetting = async (name: string) => {
        if (stored[name] === undefined) return registeredSettings.find(s => s.name === name)?.default
        return stored[name]
    }

    const loaded: LoadedPlugin = {
        plugin,
        stored,
        registeredSettings,
        setSettingCalls,
        vodProfiles: new Map(),
        liveProfiles: new Map(),
        vodPriorities: [],
        livePriorities: [],
        removeAllCalls: 0,
        spawnCalls,
        vendorReads,
        logs,
        async changeSettings(settings) {
            Object.assign(stored, settings)
            for (const callback of settingsChangeCallbacks) await callback({ ...stored })
        },
        async vod(backend, params) {
            const builder = loaded.vodProfiles.get(`${ENCODERS[backend]} ${backend}`)
            if (!builder) throw new Error(`no VOD profile ${backend}`)
            return builder(builderParams(params))
        },
        async live(backend, params) {
            const builder = loaded.liveProfiles.get(`${ENCODERS[backend]} ${backend}`)
            if (!builder) throw new Error(`no live profile ${backend}`)
            return builder(builderParams(params))
        }
    }

    const logger = Object.fromEntries(['error', 'warn', 'info', 'debug'].map(level => [
        level, (message: string) => { logs.push({ level, message }) }
    ]))

    await plugin.register({
        peertubeHelpers: { logger },
        registerSetting: (setting: RegisterServerSettingOptions) => { registeredSettings.push(setting) },
        settingsManager: {
            getSetting,
            getSettings: async (names: string[]) => Object.fromEntries(await Promise.all(names.map(async n => [n, await getSetting(n)]))),
            setSetting: async (name: string, value: SettingValue) => {
                setSettingCalls.push([name, value])
                stored[name] = value
            },
            onSettingsChange: (callback: (settings: Record<string, SettingValue>) => Promise<unknown>) => {
                settingsChangeCallbacks.push(callback)
            }
        },
        transcodingManager: {
            addVODProfile: (encoder: string, profile: string, builder: EncoderOptionsBuilder) => {
                loaded.vodProfiles.set(`${encoder} ${profile}`, builder)
                return true
            },
            addLiveProfile: (encoder: string, profile: string, builder: EncoderOptionsBuilder) => {
                loaded.liveProfiles.set(`${encoder} ${profile}`, builder)
                return true
            },
            addVODEncoderPriority: (streamType: string, encoder: string, priority: number) => {
                loaded.vodPriorities.push([streamType, encoder, priority])
            },
            addLiveEncoderPriority: (streamType: string, encoder: string, priority: number) => {
                loaded.livePriorities.push([streamType, encoder, priority])
            },
            removeAllProfilesAndEncoderPriorities: () => { loaded.removeAllCalls++ }
        }
    } as any)

    return loaded
}

/** Path of the sysfs file the plugin reads to find the vendor of a VAAPI device */
export function vendorPath(device: string) {
    return `/sys/class/drm/${basename(device)}/device/vendor`
}
