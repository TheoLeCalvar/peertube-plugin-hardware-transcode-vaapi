/**
 * Upgrades: settings stored by previous versions must keep working.
 *
 * Fixtures are the plugin settings as stored in the PeerTube database (`plugin.settings`) by each version.
 * When a release changes a setting (name, type, values), add a fixture for the last version storing the old
 * format and a test of the conversion.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, VENDOR_AMD, VENDOR_INTEL } from './helpers/plugin.mts'

const OLD_BITRATES = {
    'base-bitrate-0': '64000',
    'base-bitrate-144': '320000',
    'base-bitrate-360': '780000',
    'base-bitrate-480': '1500000',
    'base-bitrate-720': '2800000',
    'base-bitrate-1080': '5200000',
    'base-bitrate-1440': '10000000',
    'base-bitrate-2160': '22000000'
}

const FIXTURES = {
    // 0.2.x: numeric quality select (-1 = automatic), no device settings, no 240p bitrate
    '0.2.8': { 'hardware-decode': true, quality: '-1', ...OLD_BITRATES },
    // 0.3.0: device settings and 240p bitrate added, quality still numeric
    '0.3.0': {
        'hardware-decode': false, quality: '7', 'vaapi-device': '/dev/dri/renderD128', 'cuda-device': '0',
        ...OLD_BITRATES, 'base-bitrate-240': '500000'
    },
    // 0.4.0 to 0.5.1: quality presets
    '0.5.1': {
        'hardware-decode': true, quality: 'quality', 'vaapi-device': '/dev/dri/renderD128', 'cuda-device': '0',
        ...OLD_BITRATES, 'base-bitrate-240': '500000'
    }
}

/** Every setting name ever stored by a released version. Never drop one without a migration. */
const HISTORICAL_SETTINGS = [
    'hardware-decode', 'quality', 'vaapi-device', 'cuda-device',
    'base-bitrate-0', 'base-bitrate-144', 'base-bitrate-240', 'base-bitrate-360', 'base-bitrate-480',
    'base-bitrate-720', 'base-bitrate-1080', 'base-bitrate-1440', 'base-bitrate-2160'
]

describe('settings compatibility', () => {
    it('every setting stored by a previous version is still registered', async t => {
        const p = await loadPlugin(t)
        const registered = p.registeredSettings.map(s => s.name)
        for (const name of HISTORICAL_SETTINGS) assert.ok(registered.includes(name), `${name} is no longer registered, add a migration`)
    })

    for (const [version, storedSettings] of Object.entries(FIXTURES)) {
        it(`${version}: every stored select value is valid after upgrade (no blank select in the admin page)`, async t => {
            const p = await loadPlugin(t, { storedSettings })
            await p.changeSettings({})
            for (const setting of p.registeredSettings.filter(s => s.type === 'select')) {
                const values = setting.options!.map(o => o.value)
                assert.ok(values.includes(p.stored[setting.name!] as string ?? setting.default), `${setting.name}: ${p.stored[setting.name!]}`)
            }
        })

        it(`${version}: upgrade builds valid options for every backend`, async t => {
            const p = await loadPlugin(t, { storedSettings, vendors: { renderD128: VENDOR_INTEL } })
            for (const backend of ['vaapi', 'nvenc'] as const) {
                for (const options of [await p.vod(backend), await p.live(backend, { streamNum: 0 })]) {
                    for (const option of [...options.inputOptions!, ...options.outputOptions!]) {
                        assert.doesNotMatch(option, /undefined|NaN|null/)
                    }
                }
            }
        })
    }

    it('0.2.8 -> current: missing device and 240p settings use the defaults', async t => {
        const p = await loadPlugin(t, { storedSettings: FIXTURES['0.2.8'], vendors: { renderD128: VENDOR_INTEL } })
        assert.deepEqual((await p.vod('vaapi', { resolution: 240, fps: 30 })), {
            scaleFilter: { name: 'scale_vaapi=format=nv12,scale_vaapi' },
            inputOptions: ['-hwaccel vaapi', '-vaapi_device /dev/dri/renderD128', '-hwaccel_output_format vaapi'],
            outputOptions: ['-quality 4', '-b:v 500000', '-bufsize:v 1000000']
        })
        assert.deepEqual((await p.vod('nvenc')).inputOptions, ['-hwaccel cuda', '-hwaccel_device 0', '-hwaccel_output_format cuda'])
    })

    it('0.2.8 stored the checkbox as a boolean but compared it to "true": it is now read as enabled', async t => {
        const p = await loadPlugin(t, { storedSettings: { 'hardware-decode': true } })
        assert.ok((await p.vod('vaapi')).inputOptions!.includes('-hwaccel vaapi'))
    })

    it('0.5.1 -> current: settings are kept as is, nothing is rewritten', async t => {
        const p = await loadPlugin(t, { storedSettings: FIXTURES['0.5.1'], vendors: { renderD128: VENDOR_INTEL } })
        assert.deepEqual(p.setSettingCalls, [])
        assert.equal((await p.vod('vaapi')).outputOptions![0], '-quality 1')
    })
})

describe('numeric quality (up to 0.3.0) -> presets (0.4.0)', () => {
    const CONVERSIONS = [
        ['-1', 'balanced'],
        ['1', 'quality'],
        ['2', 'quality'],
        ['3', 'balanced'],
        ['4', 'balanced'],
        ['5', 'balanced'],
        ['6', 'speed'],
        ['7', 'speed'],
        // never stored by the plugin, but must not break
        [-1, 'balanced'],
        [7, 'speed'],
        ['8', 'balanced'],
        ['0', 'balanced'],
        ['garbage', 'balanced'],
        ['', 'balanced']
    ] as const

    for (const [stored, preset] of CONVERSIONS) {
        it(`${JSON.stringify(stored)} -> ${preset}, saved back to the database`, async t => {
            const p = await loadPlugin(t, { storedSettings: { quality: stored as any } })
            assert.deepEqual(p.setSettingCalls, [['quality', preset]])
            assert.equal(p.stored.quality, preset)
        })
    }

    for (const preset of ['quality', 'balanced', 'speed', 'driver-default']) {
        it(`${preset} is kept as is`, async t => {
            const p = await loadPlugin(t, { storedSettings: { quality: preset } })
            assert.deepEqual(p.setSettingCalls, [])
        })
    }

    it('converts once: the next load reads the saved preset', async t => {
        const p = await loadPlugin(t, { storedSettings: { quality: '7' } })
        await p.changeSettings({})
        await p.changeSettings({})
        assert.deepEqual(p.setSettingCalls, [['quality', 'speed']])
    })

    it('a fresh install saves nothing (PeerTube returns undefined before the setting is registered)', async t => {
        const p = await loadPlugin(t)
        await p.changeSettings({})
        assert.deepEqual(p.setSettingCalls, [])
    })

    it('Intel users keep the same driver level: automatic was the driver default, 4', async t => {
        const intel = await loadPlugin(t, { storedSettings: { quality: '-1' }, vendors: { renderD128: VENDOR_INTEL } })
        assert.equal((await intel.vod('vaapi')).outputOptions![0], '-quality 4')
        for (const [old, level] of [['1', '1'], ['7', '7']]) {
            const p = await loadPlugin(t, { storedSettings: { quality: old }, vendors: { renderD128: VENDOR_INTEL } })
            assert.equal((await p.vod('vaapi')).outputOptions![0], `-quality ${level}`)
        }
    })

    it('AMD users get the balanced preset instead of the speed one', async t => {
        const p = await loadPlugin(t, { storedSettings: { quality: '-1' }, vendors: { renderD128: VENDOR_AMD } })
        assert.equal((await p.vod('vaapi')).outputOptions![0], '-quality 1')
    })

    it('logs the conversion', async t => {
        const p = await loadPlugin(t, { storedSettings: { quality: '2' } })
        assert.ok(p.logs.some(l => l.message === 'Converting quality setting 2 to quality'))
    })
})
