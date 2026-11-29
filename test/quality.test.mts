/**
 * Quality preset translation per backend and VAAPI vendor (see README "Quality setting").
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, vendorPath, VENDOR_AMD, VENDOR_INTEL, VENDOR_NVIDIA } from './helpers/plugin.mts'

const QUALITY_OPTION = /^-(quality|preset) /

async function qualityOptions(t: any, backend: 'vaapi' | 'nvenc', quality: string, vendor?: string) {
    const p = await loadPlugin(t, {
        storedSettings: { quality },
        vendors: vendor ? { renderD128: vendor } : {}
    })
    const vod = (await p.vod(backend)).outputOptions!.filter(o => QUALITY_OPTION.test(o))
    const live = (await p.live(backend, { streamNum: 0 })).outputOptions!.filter(o => QUALITY_OPTION.test(o))
    assert.deepEqual(live, vod, 'VOD and live use the same quality options')
    return vod
}

const EXPECTED = {
    vaapi: {
        [VENDOR_INTEL]: { quality: ['-quality 1'], balanced: ['-quality 4'], speed: ['-quality 7'], 'driver-default': [] },
        [VENDOR_AMD]: { quality: ['-quality 31'], balanced: ['-quality 1'], speed: ['-quality 0'], 'driver-default': [] },
        // unknown vendor: the plugin does not know the driver scale and sends nothing
        [VENDOR_NVIDIA]: { quality: [], balanced: [], speed: [], 'driver-default': [] },
        unreadable: { quality: [], balanced: [], speed: [], 'driver-default': [] }
    },
    nvenc: { quality: ['-preset p7'], balanced: ['-preset p4'], speed: ['-preset p1'], 'driver-default': [] }
} as const

describe('quality presets', () => {
    for (const [vendor, presets] of Object.entries(EXPECTED.vaapi)) {
        for (const [quality, expected] of Object.entries(presets)) {
            it(`vaapi, vendor ${vendor}, ${quality} -> ${JSON.stringify(expected)}`, async t => {
                assert.deepEqual(await qualityOptions(t, 'vaapi', quality, vendor === 'unreadable' ? undefined : vendor), expected)
            })
        }
    }

    for (const [quality, expected] of Object.entries(EXPECTED.nvenc)) {
        for (const vendor of [undefined, VENDOR_INTEL, VENDOR_AMD]) {
            it(`nvenc, ${quality} -> ${JSON.stringify(expected)} (VAAPI vendor ${vendor ?? 'none'})`, async t => {
                assert.deepEqual(await qualityOptions(t, 'nvenc', quality, vendor), expected)
            })
        }
    }

    it('the AMD quality value has the valid, high quality preset, pre-encode and VBAQ bits', () => {
        const value = 31
        assert.equal(value & 0b1, 1, 'valid')
        assert.equal((value >> 1) & 0b11, 3, 'high quality preset')
        assert.equal((value >> 3) & 0b1, 1, 'pre-encode')
        assert.equal((value >> 4) & 0b1, 1, 'VBAQ')
    })

    it('quality options come first, before the bitrate options', async t => {
        const p = await loadPlugin(t, { vendors: { renderD128: VENDOR_INTEL } })
        for (const backend of ['vaapi', 'nvenc'] as const) {
            assert.match((await p.vod(backend)).outputOptions![0], QUALITY_OPTION)
            assert.match((await p.live(backend, { streamNum: 0 })).outputOptions![0], QUALITY_OPTION)
        }
    })
})

describe('VAAPI vendor detection', () => {
    it('reads the vendor of the configured render node', async t => {
        const p = await loadPlugin(t, { storedSettings: { 'vaapi-device': '/dev/dri/renderD129' }, vendors: { renderD129: VENDOR_AMD } })
        assert.ok(p.vendorReads.includes(vendorPath('/dev/dri/renderD129')))
        assert.deepEqual((await p.vod('vaapi')).outputOptions![0], '-quality 1')
    })

    it('trims the sysfs file content', async t => {
        // the helper returns "0x8086\n" like the kernel
        const p = await loadPlugin(t, { vendors: { renderD128: VENDOR_INTEL } })
        assert.equal((await p.vod('vaapi')).outputOptions![0], '-quality 4')
    })

    it('reads the vendor again when the VAAPI device changes', async t => {
        const p = await loadPlugin(t, { vendors: { renderD128: VENDOR_INTEL, renderD129: VENDOR_AMD } })
        assert.equal((await p.vod('vaapi')).outputOptions![0], '-quality 4')

        await p.changeSettings({ 'vaapi-device': '/dev/dri/renderD129' })
        assert.equal((await p.vod('vaapi')).outputOptions![0], '-quality 1')
        assert.equal((await p.vod('vaapi')).inputOptions![0], '-vaapi_device /dev/dri/renderD129')
    })

    it('changes the preset live when the quality setting changes', async t => {
        const p = await loadPlugin(t, { vendors: { renderD128: VENDOR_INTEL } })
        await p.changeSettings({ quality: 'speed' })
        assert.equal((await p.vod('vaapi')).outputOptions![0], '-quality 7')
        assert.equal((await p.vod('nvenc')).outputOptions![0], '-preset p1')
    })

    it('logs that the vendor is unknown, without failing', async t => {
        const p = await loadPlugin(t)
        assert.ok(p.logs.some(l => l.message.includes('Unknown vendor for VAAPI device /dev/dri/renderD128')))
        assert.ok(!p.logs.some(l => l.level === 'error'))
    })
})
