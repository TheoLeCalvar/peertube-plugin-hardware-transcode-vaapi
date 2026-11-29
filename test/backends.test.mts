/**
 * Exact encoder options produced by each backend, for VOD and live, with software and hardware decode.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, VENDOR_INTEL, ENCODERS } from './helpers/plugin.mts'

const intel = { vendors: { renderD128: VENDOR_INTEL } }
const hardwareDecode = { ...intel, storedSettings: { 'hardware-decode': true } }

describe('profiles registration', () => {
    it('registers a vaapi and a nvenc profile for VOD and live, and no default profile', async t => {
        const p = await loadPlugin(t)
        assert.deepEqual([...p.vodProfiles.keys()], ['h264_vaapi vaapi', 'h264_nvenc nvenc'])
        assert.deepEqual([...p.liveProfiles.keys()], ['h264_vaapi vaapi', 'h264_nvenc nvenc'])
    })

    it('gives both hardware encoders a priority above the PeerTube software encoders', async t => {
        const p = await loadPlugin(t)
        for (const priorities of [p.vodPriorities, p.livePriorities]) {
            assert.deepEqual(priorities, [['video', 'h264_vaapi', 1000], ['video', 'h264_nvenc', 1000]])
        }
    })

    it('removes everything on unregister', async t => {
        const p = await loadPlugin(t)
        assert.equal(await p.plugin.unregister(), true)
        assert.equal(p.removeAllCalls, 1)
    })
})

describe('vaapi backend', () => {
    it('VOD, software decode', async t => {
        const p = await loadPlugin(t, intel)
        assert.deepEqual(await p.vod('vaapi', { resolution: 720, fps: 30 }), {
            scaleFilter: { name: 'format=nv12,hwupload,scale_vaapi' },
            inputOptions: ['-vaapi_device /dev/dri/renderD128'],
            outputOptions: ['-quality 4', '-b:v 2800000', '-bufsize:v 5600000']
        })
    })

    it('VOD, hardware decode', async t => {
        const p = await loadPlugin(t, hardwareDecode)
        assert.deepEqual(await p.vod('vaapi', { resolution: 1080, fps: 30 }), {
            scaleFilter: { name: 'scale_vaapi=format=nv12,scale_vaapi' },
            inputOptions: ['-hwaccel vaapi', '-vaapi_device /dev/dri/renderD128', '-hwaccel_output_format vaapi'],
            outputOptions: ['-quality 4', '-b:v 5200000', '-bufsize:v 10400000']
        })
    })

    it('live, software decode', async t => {
        const p = await loadPlugin(t, intel)
        assert.deepEqual(await p.live('vaapi', { resolution: 720, fps: 30, streamNum: 0 }), {
            scaleFilter: { name: 'format=nv12,hwupload,scale_vaapi' },
            inputOptions: ['-vaapi_device /dev/dri/renderD128'],
            outputOptions: [
                '-quality 4',
                '-r:v:0 30',
                '-profile:v:0 high',
                '-level:v:0 3.1',
                '-g:v:0 60',
                '-b:v:0 2800000',
                '-bufsize:v:0 5600000'
            ]
        })
    })

    it('live, hardware decode', async t => {
        const p = await loadPlugin(t, hardwareDecode)
        assert.deepEqual(await p.live('vaapi', { resolution: 480, fps: 60, streamNum: 0 }), {
            scaleFilter: { name: 'scale_vaapi=format=nv12,scale_vaapi' },
            inputOptions: ['-hwaccel vaapi', '-vaapi_device /dev/dri/renderD128', '-hwaccel_output_format vaapi'],
            outputOptions: [
                '-quality 4',
                '-r:v:0 60',
                '-profile:v:0 high',
                '-level:v:0 3.1',
                '-g:v:0 120',
                '-b:v:0 2100000',
                '-bufsize:v:0 4200000'
            ]
        })
    })

    it('uses the configured VAAPI device', async t => {
        const p = await loadPlugin(t, { storedSettings: { 'vaapi-device': '/dev/dri/renderD129', 'hardware-decode': true } })
        const options = await p.vod('vaapi')
        assert.deepEqual(options.inputOptions, ['-hwaccel vaapi', '-vaapi_device /dev/dri/renderD129', '-hwaccel_output_format vaapi'])
        // the hardware decode probe uses the same device
        assert.ok(p.spawnCalls[0].args.join(' ').includes('-vaapi_device /dev/dri/renderD129'))
    })
})

describe('nvenc backend', () => {
    const nvencVodOutput = (suffix: string, bitrate: number) => [
        '-preset p4',
        `-pix_fmt:v${suffix} cuda`,
        `-profile:v${suffix} high`,
        `-rc:v${suffix} vbr`,
        `-b:v${suffix} ${bitrate}`,
        `-maxrate:v${suffix} ${bitrate}`,
        `-bufsize:v${suffix} ${bitrate * 2}`
    ]

    it('VOD, software decode', async t => {
        const p = await loadPlugin(t)
        assert.deepEqual(await p.vod('nvenc', { resolution: 720, fps: 30 }), {
            scaleFilter: { name: 'format=nv12,hwupload_cuda,scale_cuda' },
            inputOptions: ['-init_hw_device cuda=cu:0', '-filter_hw_device cu'],
            outputOptions: nvencVodOutput('', 2800000)
        })
    })

    it('VOD, hardware decode', async t => {
        const p = await loadPlugin(t, { storedSettings: { 'hardware-decode': true } })
        assert.deepEqual(await p.vod('nvenc', { resolution: 1080, fps: 30 }), {
            scaleFilter: { name: 'scale_cuda=format=nv12,scale_cuda' },
            inputOptions: ['-hwaccel cuda', '-hwaccel_device 0', '-hwaccel_output_format cuda'],
            outputOptions: nvencVodOutput('', 5200000)
        })
    })

    it('live, software decode: no -level, nvenc picks it', async t => {
        const p = await loadPlugin(t)
        assert.deepEqual(await p.live('nvenc', { resolution: 1080, fps: 30, streamNum: 0 }), {
            scaleFilter: { name: 'format=nv12,hwupload_cuda,scale_cuda' },
            inputOptions: ['-init_hw_device cuda=cu:0', '-filter_hw_device cu'],
            outputOptions: [
                '-preset p4',
                '-r:v:0 30',
                '-g:v:0 60',
                ...nvencVodOutput(':0', 5200000).slice(1)
            ]
        })
    })

    it('live, hardware decode', async t => {
        const p = await loadPlugin(t, { storedSettings: { 'hardware-decode': true } })
        const options = await p.live('nvenc', { resolution: 720, fps: 30, streamNum: 0 })
        assert.deepEqual(options.scaleFilter, { name: 'scale_cuda=format=nv12,scale_cuda' })
        assert.deepEqual(options.inputOptions, ['-hwaccel cuda', '-hwaccel_device 0', '-hwaccel_output_format cuda'])
    })

    it('uses the configured CUDA device', async t => {
        const p = await loadPlugin(t, { storedSettings: { 'cuda-device': '1' } })
        assert.deepEqual((await p.vod('nvenc')).inputOptions, ['-init_hw_device cuda=cu:1', '-filter_hw_device cu'])

        await p.changeSettings({ 'hardware-decode': true })
        assert.deepEqual((await p.vod('nvenc')).inputOptions, ['-hwaccel cuda', '-hwaccel_device 1', '-hwaccel_output_format cuda'])
    })

    it('never sends a -quality option (VAAPI only) whatever the VAAPI vendor', async t => {
        const p = await loadPlugin(t, intel)
        const options = await p.vod('nvenc')
        assert.ok(!options.outputOptions!.some(o => o.startsWith('-quality')))
    })
})

describe('common to all backends', () => {
    for (const backend of Object.keys(ENCODERS) as ('vaapi' | 'nvenc')[]) {
        describe(backend, () => {
            it('suffixes per-stream options with the live stream number', async t => {
                const p = await loadPlugin(t, intel)
                await p.live(backend, { streamNum: 0 })
                const options = await p.live(backend, { streamNum: 2 })
                for (const option of options.outputOptions!) {
                    const name = option.split(' ')[0]
                    // -quality and -preset are not per-stream
                    if (['-quality', '-preset'].includes(name)) continue
                    assert.match(name, /:v:2$/, option)
                }
            })

            it('each live stream keeps its own -bufsize (ffmpeg applies the last unsuffixed one to all streams)', async t => {
                const p = await loadPlugin(t, intel)
                const bufsizes = []
                for (const [streamNum, resolution] of [1080, 720, 360].entries()) {
                    const options = await p.live(backend, { streamNum, resolution, fps: 30 })
                    bufsizes.push(options.outputOptions!.filter(o => o.startsWith('-bufsize')))
                }
                assert.deepEqual(bufsizes, [['-bufsize:v:0 10400000'], ['-bufsize:v:1 5600000'], ['-bufsize:v:2 1560000']])
            })

            it('adds hardware init options only to the first stream of a live command', async t => {
                const p = await loadPlugin(t, intel)
                const streams = []
                for (const streamNum of [0, 1, 2]) streams.push(await p.live(backend, { streamNum, resolution: [1080, 720, 360][streamNum] }))
                assert.notDeepEqual(streams[0].inputOptions, [])
                assert.deepEqual(streams[1].inputOptions, [])
                assert.deepEqual(streams[2].inputOptions, [])

                // next live (or restarted live): streamNum goes back to 0
                const next = await p.live(backend, { streamNum: 0 })
                assert.deepEqual(next.inputOptions, streams[0].inputOptions)
            })

            it('a live with a single stream gets the init options every time', async t => {
                const p = await loadPlugin(t, intel)
                for (let i = 0; i < 3; i++) {
                    assert.notDeepEqual((await p.live(backend, { streamNum: 0 })).inputOptions, [])
                }
            })

            it('VOD jobs always get the init options, even interleaved with a live', async t => {
                const p = await loadPlugin(t, intel)
                await p.live(backend, { streamNum: 0 })
                assert.notDeepEqual((await p.vod(backend)).inputOptions, [])
                assert.notDeepEqual((await p.vod(backend)).inputOptions, [])
                // the live command being built is not disturbed
                assert.deepEqual((await p.live(backend, { streamNum: 1 })).inputOptions, [])
            })

            it('keeps the same scale filter for all streams of a live', async t => {
                const p = await loadPlugin(t, intel)
                const first = await p.live(backend, { streamNum: 0 })
                const second = await p.live(backend, { streamNum: 1 })
                assert.deepEqual(first.scaleFilter, second.scaleFilter)
            })

            it('the scale filter name accepts the =w=...:h=... PeerTube appends', async t => {
                const p = await loadPlugin(t, intel)
                for (const hw of [false, true]) {
                    await p.changeSettings({ 'hardware-decode': hw })
                    const name = (await p.vod(backend)).scaleFilter!.name
                    // last filter of the chain is the scaler, without options
                    const last = name.split(',').at(-1)!
                    assert.match(last, /^scale_(vaapi|cuda)$/)
                }
            })

            it('options are "-name value" strings, never empty or containing undefined/NaN', async t => {
                const p = await loadPlugin(t, intel)
                for (const hw of [false, true]) {
                    await p.changeSettings({ 'hardware-decode': hw })
                    for (const options of [await p.vod(backend), await p.live(backend, { streamNum: 0 })]) {
                        for (const option of [...options.inputOptions!, ...options.outputOptions!]) {
                            assert.match(option, /^-[\w:]+ \S+$/, option)
                            assert.doesNotMatch(option, /undefined|NaN|null/, option)
                        }
                    }
                }
            })
        })
    }
})
