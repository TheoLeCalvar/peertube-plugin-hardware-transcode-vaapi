/**
 * Settings registered in the PeerTube admin page and how their values are read.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, VENDOR_INTEL } from './helpers/plugin.mts'

const BITRATE_RESOLUTIONS = [0, 144, 240, 360, 480, 720, 1080, 1440, 2160]

describe('registered settings', () => {
    it('registers the settings in this order, with these types and defaults', async t => {
        const p = await loadPlugin(t)
        assert.deepEqual(p.registeredSettings.map(s => [s.name, s.type, s.default]), [
            ['backend-description', 'html', undefined],
            ['hardware-decode', 'input-checkbox', false],
            ['quality', 'select', 'balanced'],
            ['vaapi-device', 'input', '/dev/dri/renderD128'],
            ['cuda-device', 'input', '0'],
            ['base-bitrate-description', 'html', undefined],
            ['base-bitrate-0', 'input', '64000'],
            ['base-bitrate-144', 'input', '320000'],
            ['base-bitrate-240', 'input', '500000'],
            ['base-bitrate-360', 'input', '780000'],
            ['base-bitrate-480', 'input', '1500000'],
            ['base-bitrate-720', 'input', '2800000'],
            ['base-bitrate-1080', 'input', '5200000'],
            ['base-bitrate-1440', 'input', '10000000'],
            ['base-bitrate-2160', 'input', '22000000']
        ])
    })

    it('every setting has a label and a description', async t => {
        const p = await loadPlugin(t)
        for (const setting of p.registeredSettings) {
            assert.ok(setting.label, setting.name)
            assert.ok(setting.descriptionHTML, setting.name)
        }
    })

    it('bitrate labels name the resolution', async t => {
        const p = await loadPlugin(t)
        const labels = p.registeredSettings.filter(s => s.name?.startsWith('base-bitrate-') && s.type === 'input').map(s => s.label)
        assert.deepEqual(labels, [
            'Base bitrate for audio only',
            'Base bitrate for 144p', 'Base bitrate for 240p', 'Base bitrate for 360p', 'Base bitrate for 480p',
            'Base bitrate for 720p', 'Base bitrate for 1080p', 'Base bitrate for 1440p', 'Base bitrate for 4K'
        ])
    })

    it('registers the default bitrates even when other values are stored', async t => {
        const p = await loadPlugin(t, { storedSettings: { 'base-bitrate-720': '1000' } })
        assert.equal(p.registeredSettings.find(s => s.name === 'base-bitrate-720')!.default, '2800000')
        assert.equal(p.registeredSettings.find(s => s.name === 'base-bitrate-720')!.descriptionHTML, 'Default value: 2800000')
    })

    it('quality select offers the four presets, default included', async t => {
        const p = await loadPlugin(t)
        const quality = p.registeredSettings.find(s => s.name === 'quality')!
        const values = quality.options!.map(o => o.value)
        assert.deepEqual(values, ['quality', 'balanced', 'speed', 'driver-default'])
        assert.ok(values.includes(quality.default as string))
    })

    it('description settings are private (not exposed to clients)', async t => {
        const p = await loadPlugin(t)
        for (const setting of p.registeredSettings.filter(s => s.type === 'html')) {
            assert.equal(setting.private, true, setting.name)
        }
    })
})

describe('reading settings', () => {
    it('fresh install: all defaults', async t => {
        const p = await loadPlugin(t, { vendors: { renderD128: VENDOR_INTEL } })
        assert.deepEqual(await p.vod('vaapi', { resolution: 720, fps: 30 }), {
            scaleFilter: { name: 'format=nv12,hwupload,scale_vaapi' },
            inputOptions: ['-vaapi_device /dev/dri/renderD128'],
            outputOptions: ['-quality 4', '-b:v 2800000', '-bufsize:v 5600000']
        })
        assert.deepEqual(p.setSettingCalls, [])
    })

    it('the defaults are the same before and after registration (PeerTube returns registered defaults)', async t => {
        // register() reads the settings before registering them: getSetting returns undefined at that time
        const p = await loadPlugin(t, { vendors: { renderD128: VENDOR_INTEL } })
        const before = await p.vod('vaapi')
        await p.changeSettings({})
        assert.deepEqual(await p.vod('vaapi'), before)
    })

    for (const [value, expected] of [[true, true], [false, false], ['true', true], ['false', false], [undefined, false], ['', false], ['1', false]] as const) {
        it(`hardware-decode ${JSON.stringify(value)} -> ${expected}`, async t => {
            const p = await loadPlugin(t, { storedSettings: { 'hardware-decode': value as any } })
            const hardware = (await p.vod('vaapi')).inputOptions!.includes('-hwaccel vaapi')
            assert.equal(hardware, expected)
        })
    }

    for (const [value, expected] of [
        ['/dev/dri/renderD129', '/dev/dri/renderD129'],
        ['  /dev/dri/renderD129  ', '/dev/dri/renderD129'],
        ['', '/dev/dri/renderD128'],
        ['   ', '/dev/dri/renderD128'],
        [undefined, '/dev/dri/renderD128'],
        [true, '/dev/dri/renderD128']
    ] as const) {
        it(`vaapi-device ${JSON.stringify(value)} -> ${expected}`, async t => {
            const p = await loadPlugin(t, { storedSettings: { 'vaapi-device': value as any } })
            assert.deepEqual((await p.vod('vaapi')).inputOptions, [`-vaapi_device ${expected}`])
        })
    }

    for (const [value, expected] of [['1', '1'], [' 2 ', '2'], ['', '0'], [undefined, '0']] as const) {
        it(`cuda-device ${JSON.stringify(value)} -> ${expected}`, async t => {
            const p = await loadPlugin(t, { storedSettings: { 'cuda-device': value as any } })
            assert.deepEqual((await p.vod('nvenc')).inputOptions, [`-init_hw_device cuda=cu:${expected}`, '-filter_hw_device cu'])
        })
    }

    for (const [value, expected] of [
        ['1000000', 1_000_000],
        [1_000_000, 1_000_000],
        [' 1000000 ', 1_000_000],
        ['', 2_800_000],
        ['abc', 2_800_000],
        ['0', 2_800_000],
        [undefined, 2_800_000]
    ] as const) {
        it(`base-bitrate-720 ${JSON.stringify(value)} -> ${expected}`, async t => {
            const p = await loadPlugin(t, { storedSettings: { 'base-bitrate-720': value as any } })
            assert.ok((await p.vod('vaapi', { resolution: 720, fps: 30 })).outputOptions!.includes(`-b:v ${expected}`))
        })
    }

    it('a negative bitrate falls back to the default', { todo: 'parseInt("-5") is truthy, -5 is used as bitrate' }, async t => {
        const p = await loadPlugin(t, { storedSettings: { 'base-bitrate-720': '-5' } })
        assert.ok((await p.vod('vaapi', { resolution: 720, fps: 30 })).outputOptions!.includes('-b:v 2800000'))
    })

    it('every resolution reads its own bitrate setting', async t => {
        const storedSettings = Object.fromEntries(BITRATE_RESOLUTIONS.map((r, i) => [`base-bitrate-${r}`, String(1_000_000 + i)]))
        const p = await loadPlugin(t, { storedSettings })
        for (const [i, resolution] of BITRATE_RESOLUTIONS.entries()) {
            assert.ok((await p.vod('vaapi', { resolution, fps: 30 })).outputOptions!.includes(`-b:v ${1_000_000 + i}`), `${resolution}p`)
        }
    })

    it('settings changes are applied without restarting', async t => {
        const p = await loadPlugin(t, { vendors: { renderD128: VENDOR_INTEL } })
        await p.changeSettings({
            'hardware-decode': true,
            quality: 'quality',
            'vaapi-device': '/dev/dri/renderD128',
            'base-bitrate-720': '1000000'
        })
        assert.deepEqual(await p.vod('vaapi', { resolution: 720, fps: 30 }), {
            scaleFilter: { name: 'scale_vaapi=format=nv12,scale_vaapi' },
            inputOptions: ['-hwaccel vaapi', '-vaapi_device /dev/dri/renderD128', '-hwaccel_output_format vaapi'],
            outputOptions: ['-quality 1', '-b:v 1000000', '-bufsize:v 2000000']
        })
    })

    it('a bitrate reset to an empty value goes back to the default', async t => {
        const p = await loadPlugin(t, { storedSettings: { 'base-bitrate-720': '1000000' } })
        await p.changeSettings({ 'base-bitrate-720': '' })
        assert.ok((await p.vod('vaapi', { resolution: 720, fps: 30 })).outputOptions!.includes('-b:v 2800000'))
    })
})
