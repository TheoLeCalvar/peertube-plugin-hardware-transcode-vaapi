/**
 * Hardware decode: per-format probe with the real ffmpeg (mocked here), cache, fallback to software decode.
 */
import { describe, it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, videoProbe, VENDOR_INTEL, type ProbeResult } from './helpers/plugin.mts'

const enabled = { 'hardware-decode': true }
const SOFTWARE_INPUT = {
    vaapi: ['-vaapi_device /dev/dri/renderD128'],
    nvenc: ['-init_hw_device cuda=cu:0', '-filter_hw_device cu']
}
const HARDWARE_INPUT = {
    vaapi: ['-hwaccel vaapi', '-vaapi_device /dev/dri/renderD128', '-hwaccel_output_format vaapi'],
    nvenc: ['-hwaccel cuda', '-hwaccel_device 0', '-hwaccel_output_format cuda']
}

function load(t: any, probe: (args: string[]) => ProbeResult = () => 0, storedSettings = enabled) {
    return loadPlugin(t, { storedSettings, probe, vendors: { renderD128: VENDOR_INTEL } })
}

/** Sets (or unsets) FFMPEG_PATH for the duration of the test */
function setFfmpegPath(t: TestContext, value: string | undefined) {
    const previous = process.env.FFMPEG_PATH
    t.after(() => {
        if (previous === undefined) delete process.env.FFMPEG_PATH
        else process.env.FFMPEG_PATH = previous
    })
    if (value === undefined) delete process.env.FFMPEG_PATH
    else process.env.FFMPEG_PATH = value
}

describe('hardware decode', () => {
    it('is disabled by default and never runs ffmpeg', async t => {
        const p = await loadPlugin(t)
        assert.deepEqual((await p.vod('vaapi')).inputOptions, SOFTWARE_INPUT.vaapi)
        assert.deepEqual((await p.vod('nvenc')).inputOptions, SOFTWARE_INPUT.nvenc)
        assert.equal(p.spawnCalls.length, 0)
    })

    it('probes the input with the vaapi hardware pipeline', async t => {
        // the CI sets FFMPEG_PATH for the static ffmpeg checks
        setFfmpegPath(t, undefined)
        const p = await load(t)
        await p.vod('vaapi', { input: '/data/in.mp4' })
        assert.equal(p.spawnCalls.length, 1)
        assert.equal(p.spawnCalls[0].command, 'ffmpeg')
        assert.deepEqual(p.spawnCalls[0].args, [
            '-hide_banner', '-nostdin', '-loglevel', 'error',
            '-hwaccel', 'vaapi', '-vaapi_device', '/dev/dri/renderD128', '-hwaccel_output_format', 'vaapi',
            '-i', '/data/in.mp4',
            '-map', '0:1',
            '-frames:v', '2',
            '-vf', 'scale_vaapi=format=nv12,scale_vaapi=w=-2:h=144',
            '-f', 'null', '-'
        ])
    })

    it('probes the input with the nvenc hardware pipeline', async t => {
        const p = await load(t)
        await p.vod('nvenc', { input: '/data/in.mp4' })
        assert.deepEqual(p.spawnCalls[0].args, [
            '-hide_banner', '-nostdin', '-loglevel', 'error',
            '-hwaccel', 'cuda', '-hwaccel_device', '0', '-hwaccel_output_format', 'cuda',
            '-i', '/data/in.mp4',
            '-map', '0:1',
            '-frames:v', '2',
            '-vf', 'scale_cuda=format=nv12,scale_cuda=w=-2:h=144',
            '-f', 'null', '-'
        ])
    })

    it('uses FFMPEG_PATH when set, like PeerTube', async t => {
        setFfmpegPath(t, '/opt/ffmpeg/bin/ffmpeg')
        const p = await load(t)
        await p.vod('vaapi')
        assert.equal(p.spawnCalls[0].command, '/opt/ffmpeg/bin/ffmpeg')
    })

    for (const backend of ['vaapi', 'nvenc'] as const) {
        it(`${backend}: supported format uses hardware decode, VOD and live`, async t => {
            const p = await load(t)
            assert.deepEqual((await p.vod(backend)).inputOptions, HARDWARE_INPUT[backend])
            assert.deepEqual((await p.live(backend, { streamNum: 0 })).inputOptions, HARDWARE_INPUT[backend])
            assert.ok(p.logs.some(l => l.message.includes(`Hardware decode of h264 High yuv420p with ${backend}: supported`)))
        })

        it(`${backend}: unsupported format falls back to software decode`, async t => {
            const p = await load(t, () => 1)
            const options = await p.vod(backend)
            assert.deepEqual(options.inputOptions, SOFTWARE_INPUT[backend])
            assert.equal(options.scaleFilter!.name, backend === 'vaapi' ? 'format=nv12,hwupload,scale_vaapi' : 'format=nv12,hwupload_cuda,scale_cuda')
            assert.ok(p.logs.some(l => l.message.includes(`with ${backend}: not supported, using software decode`)))
        })
    }

    it('tests each format once, then uses the cached result', async t => {
        const p = await load(t)
        await p.vod('vaapi', { input: '/a.mp4' })
        await p.vod('vaapi', { input: '/b.mp4' })
        await p.live('vaapi', { input: '/c.mp4', streamNum: 0 })
        assert.equal(p.spawnCalls.length, 1)
    })

    it('runs a single probe for concurrent jobs of the same format', async t => {
        const p = await load(t)
        await Promise.all([p.vod('vaapi', { input: '/a.mp4' }), p.vod('vaapi', { input: '/b.mp4' }), p.vod('vaapi', { input: '/c.mp4' })])
        assert.equal(p.spawnCalls.length, 1)
    })

    it('caches per backend', async t => {
        const p = await load(t)
        await p.vod('vaapi')
        await p.vod('nvenc')
        await p.vod('vaapi')
        await p.vod('nvenc')
        assert.equal(p.spawnCalls.length, 2)
    })

    it('distinguishes formats by codec, profile, pixel format and >4K size', async t => {
        // only 10 bits H.264 fails
        const p = await load(t, args => args.includes('/10bits.mp4') ? 1 : 0)
        const formats = [
            ['/8bits.mp4', {}],
            ['/10bits.mp4', { profile: 'High 10', pix_fmt: 'yuv420p10le' }],
            ['/hevc.mp4', { codec_name: 'hevc', profile: 'Main' }],
            ['/8k.mp4', { width: 7680, height: 4320 }],
            ['/portrait-8k.mp4', { width: 4320, height: 7680 }],
            ['/4k.mp4', { width: 4096, height: 2160 }]
        ] as const
        for (const [input, stream] of formats) await p.vod('vaapi', { input, inputProbe: videoProbe(stream) })
        // 4096 wide is not >4K, same format as 8bits.mp4; both 8K share the '>4K' key
        assert.deepEqual(p.spawnCalls.map(c => c.args[c.args.indexOf('-i') + 1]), ['/8bits.mp4', '/10bits.mp4', '/hevc.mp4', '/8k.mp4'])

        assert.deepEqual((await p.vod('vaapi', { input: '/other-10bits.mp4', inputProbe: videoProbe({ profile: 'High 10', pix_fmt: 'yuv420p10le' }) })).inputOptions, SOFTWARE_INPUT.vaapi)
        assert.deepEqual((await p.vod('vaapi', { input: '/other-8bits.mp4' })).inputOptions, HARDWARE_INPUT.vaapi)
        assert.equal(p.spawnCalls.length, 4)
    })

    it('ignores cover art streams when picking the video stream to test', async t => {
        const p = await load(t)
        const inputProbe = {
            streams: [
                { index: 0, codec_type: 'video', codec_name: 'mjpeg', profile: 'Baseline', pix_fmt: 'yuvj420p', disposition: { attached_pic: 1 } },
                { index: 1, codec_type: 'audio', codec_name: 'aac' },
                { index: 2, codec_type: 'video', codec_name: 'h264', profile: 'High', pix_fmt: 'yuv420p', width: 1280, height: 720, disposition: { attached_pic: 0 } }
            ]
        } as any
        await p.vod('vaapi', { inputProbe })
        const args = p.spawnCalls[0].args
        assert.equal(args[args.indexOf('-map') + 1], '0:2')
        assert.ok(p.logs.some(l => l.message.includes('h264 High yuv420p')))
    })

    it('without input probe (PeerTube < 6): tests the first video stream, every time', async t => {
        const p = await load(t)
        await p.vod('vaapi', { inputProbe: undefined, input: '/a.mp4' })
        await p.vod('vaapi', { inputProbe: undefined, input: '/a.mp4' })
        assert.equal(p.spawnCalls.length, 2)
        const args = p.spawnCalls[0].args
        assert.equal(args[args.indexOf('-map') + 1], '0:v:0')
    })

    it('a timed out probe is killed, uses software decode and is tested again next time', async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const p = await load(t, () => 'hang')

        const job = p.vod('vaapi')
        assert.equal(p.spawnCalls.length, 1)
        t.mock.timers.tick(30_000)
        assert.deepEqual((await job).inputOptions, SOFTWARE_INPUT.vaapi)
        assert.equal(p.spawnCalls[0].process.killedWith, 'SIGKILL')
        assert.ok(p.logs.some(l => l.level === 'warn' && l.message.includes('timed out')))

        const retry = p.vod('vaapi')
        t.mock.timers.tick(30_000)
        await retry
        assert.equal(p.spawnCalls.length, 2)
    })

    it('a probe killed for another reason is treated like a timeout', async t => {
        const p = await load(t, () => null)
        assert.deepEqual((await p.vod('vaapi')).inputOptions, SOFTWARE_INPUT.vaapi)
        await p.vod('vaapi')
        assert.equal(p.spawnCalls.length, 2)
    })

    it('does not wait for the timeout when the probe exits', async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const p = await load(t, () => 0)
        // resolves without ticking the mocked timers
        assert.deepEqual((await p.vod('vaapi')).inputOptions, HARDWARE_INPUT.vaapi)
    })

    it('ffmpeg that cannot be started gives software decode, without throwing', async t => {
        const p = await load(t, () => 'error')
        assert.deepEqual((await p.vod('nvenc')).inputOptions, SOFTWARE_INPUT.nvenc)
        assert.ok(p.logs.some(l => l.level === 'warn' && l.message.includes('Cannot run ffmpeg')))
    })

    it('settings changes clear the cache (devices may have changed)', async t => {
        let supported = false
        const p = await load(t, () => supported ? 0 : 1)
        assert.deepEqual((await p.vod('vaapi')).inputOptions, SOFTWARE_INPUT.vaapi)

        supported = true
        await p.changeSettings({ 'vaapi-device': '/dev/dri/renderD128' })
        assert.deepEqual((await p.vod('vaapi')).inputOptions, HARDWARE_INPUT.vaapi)
        assert.equal(p.spawnCalls.length, 2)
    })

    it('can be enabled and disabled without restarting', async t => {
        const p = await load(t, () => 0, {} as any)
        assert.deepEqual((await p.vod('vaapi')).inputOptions, SOFTWARE_INPUT.vaapi)
        await p.changeSettings({ 'hardware-decode': true })
        assert.deepEqual((await p.vod('vaapi')).inputOptions, HARDWARE_INPUT.vaapi)
        await p.changeSettings({ 'hardware-decode': false })
        assert.deepEqual((await p.vod('vaapi')).inputOptions, SOFTWARE_INPUT.vaapi)
    })

    it('a live where the GPU cannot decode the input uses software decode for every stream', async t => {
        const p = await load(t, () => 1)
        const streams = []
        for (const streamNum of [0, 1, 2]) streams.push(await p.live('vaapi', { streamNum }))
        assert.deepEqual(streams[0].inputOptions, SOFTWARE_INPUT.vaapi)
        for (const s of streams) assert.equal(s.scaleFilter!.name, 'format=nv12,hwupload,scale_vaapi')
    })
})
