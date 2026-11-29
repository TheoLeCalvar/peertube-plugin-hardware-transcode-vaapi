/**
 * The generated options against a real ffmpeg.
 *
 * - Static checks (need ffmpeg, no GPU): every option, value, filter and filter option the plugin
 *   generates exists in this ffmpeg build. Catches typos and options removed from ffmpeg.
 *   Skipped when ffmpeg is not installed, backends whose encoder is not built in are skipped.
 *   FFMPEG_PATH selects the ffmpeg binary (e.g. the one of the PeerTube image).
 *
 * - GPU runs (opt-in, TEST_GPU=vaapi,nvenc): transcode test videos with the commands PeerTube builds
 *   from the plugin options (VOD and a 3 renditions live), with the real hardware decode probe,
 *   and check the outputs with ffprobe. TEST_VAAPI_DEVICE / TEST_CUDA_DEVICE pick the device.
 */
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    FFMPEG, encoderOptions, encoders, filterOptions, filters, globalOptions, hasFfmpeg, hwaccels, liveCommand,
    parseOption, pixelFormats, probe, run, vodCommand
} from './helpers/ffmpeg.mts'
import { ENCODERS, loadPlugin, VENDOR_AMD, VENDOR_INTEL, type BackendName } from './helpers/plugin.mts'

const BACKENDS = Object.keys(ENCODERS) as BackendName[]

/** "exit code N", or the signal when ffmpeg crashed (e.g. a VAAPI driver crashing at exit) */
function exitReason(result: { status: number | null, signal: NodeJS.Signals | null }) {
    return result.status === null ? `killed by ${result.signal}` : `exit code ${result.status}`
}
const ffmpegAvailable = hasFfmpeg()

describe('options exist in ffmpeg', { skip: ffmpegAvailable ? false : `${FFMPEG} not found` }, () => {
    const available = ffmpegAvailable ? encoders() : new Set<string>()

    for (const backend of BACKENDS) {
        const encoder = ENCODERS[backend]

        it(`${backend} (${encoder})`, { skip: available.has(encoder) ? false : `${encoder} not built in ${FFMPEG}` }, async t => {
            const { cli, codec } = globalOptions()
            const privateOptions = encoderOptions(encoder)
            const allFilters = filters()
            const accels = hwaccels()
            const pixFmts = pixelFormats()
            const encoderHelp = run(FFMPEG, ['-hide_banner', '-h', `encoder=${encoder}`]).stdout
            const encoderPixFmts = new Set(/Supported pixel formats: (.*)/.exec(encoderHelp)?.[1].trim().split(/\s+/))

            const checkInput = (option: string) => {
                const { name, value } = parseOption(option)
                assert.ok(cli.has(name), `unknown input option ${option}`)
                if (name === 'hwaccel') assert.ok(accels.has(value), `unknown hwaccel ${value}`)
                if (name === 'hwaccel_output_format') assert.ok(pixFmts.has(value), `unknown pixel format ${value}`)
                if (name === 'init_hw_device') assert.ok(accels.has(value.split('=')[0]), `unknown device type in ${option}`)
            }

            const checkOutput = (option: string) => {
                const { name, specifier, value } = parseOption(option)
                assert.ok(specifier === '' || /^v(:\d+)?$/.test(specifier), `bad stream specifier in ${option}`)
                const avOption = privateOptions.get(name) ?? codec.get(name)
                assert.ok(avOption || cli.has(name), `${encoder} has no option ${option}`)
                if (avOption && avOption.constants.size > 0 && !/^-?\d+(\.\d+)?$/.test(value)) {
                    assert.ok(avOption.constants.has(value), `${option}: ${value} not in ${[...avOption.constants].join(', ')}`)
                }
                if (avOption?.type === 'int' || avOption?.type === 'int64') {
                    assert.ok(/^-?\d+$/.test(value) || avOption.constants.has(value), `${option} must be an integer or a named constant`)
                }
                if (name === 'pix_fmt') assert.ok(encoderPixFmts.has(value), `${encoder} does not accept pixel format ${value}`)
            }

            const checkScaleFilter = (chain: string) => {
                const parts = chain.split(',')
                for (const [i, part] of parts.entries()) {
                    const [name, ...rest] = part.split('=')
                    assert.ok(allFilters.has(name), `unknown filter ${name}`)
                    const keys = rest.length ? rest.join('=').split(':').map(kv => kv.split('=')) : []
                    // PeerTube appends =w=...:h=... to the last filter
                    if (i === parts.length - 1) keys.push(['w', '-2'], ['h', '720'])
                    const known = filterOptions(name)
                    for (const [key, value] of keys) {
                        // positional value, e.g. format=nv12
                        if (value === undefined) {
                            assert.ok(known.size > 0, `filter ${name} takes no option`)
                            if (name === 'format') assert.ok(pixFmts.has(key), `unknown pixel format in ${part}`)
                            continue
                        }
                        assert.ok(known.has(key), `filter ${name} has no option ${key}`)
                        if (key === 'format') assert.ok(pixFmts.has(value), `unknown pixel format ${value}`)
                    }
                }
            }

            let checked = 0
            for (const vendor of [VENDOR_INTEL, VENDOR_AMD]) {
                for (const hardwareDecode of [false, true]) {
                    for (const quality of ['quality', 'balanced', 'speed', 'driver-default']) {
                        const p = await loadPlugin(t, { storedSettings: { 'hardware-decode': hardwareDecode, quality }, vendors: { renderD128: vendor } })
                        const all = [await p.vod(backend), await p.live(backend, { streamNum: 0 }), await p.live(backend, { streamNum: 1 })]
                        for (const options of all) {
                            options.inputOptions!.forEach(checkInput)
                            options.outputOptions!.forEach(checkOutput)
                            checkScaleFilter(options.scaleFilter!.name)
                            checked++
                        }
                        // the hardware decode probe command too
                        for (const call of p.spawnCalls) {
                            const vf = call.args[call.args.indexOf('-vf') + 1]
                            checkScaleFilter(vf.replace(/=w=-2:h=144$/, ''))
                        }
                    }
                }
            }
            t.diagnostic(`${checked} option sets checked against ${FFMPEG}`)
        })
    }
})

const gpuBackends = (process.env.TEST_GPU ?? '').split(',').map(s => s.trim()).filter(Boolean) as BackendName[]

describe('GPU transcoding', { skip: gpuBackends.length ? false : 'set TEST_GPU=vaapi,nvenc to run on the GPU' }, () => {
    let dir: string
    const inputs: Record<string, string> = {}

    before(() => {
        dir = mkdtempSync(join(tmpdir(), 'peertube-hw-transcode-'))
        const sources: Record<string, string[]> = {
            // the usual upload
            'h264-8bits': ['-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p'],
            // most GPUs cannot decode it: hardware decode must fall back to software decode
            'h264-10bits': ['-c:v', 'libx264', '-profile:v', 'high10', '-pix_fmt', 'yuv420p10le'],
            // iPhone videos (#9)
            'hevc-10bits': ['-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-x265-params', 'log-level=error']
        }
        const available = encoders()
        for (const [name, codec] of Object.entries(sources)) {
            if (!available.has(codec[1])) continue
            const file = join(dir, `${name}.mp4`)
            const result = run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=3', ...codec, file])
            assert.equal(result.status, 0, `${exitReason(result)}\n${result.stderr}`)
            inputs[name] = file
        }
        assert.ok(inputs['h264-8bits'], 'libx264 is needed to create the test videos')
    })

    after(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

    const settings = {
        'vaapi-device': process.env.TEST_VAAPI_DEVICE ?? '/dev/dri/renderD128',
        'cuda-device': process.env.TEST_CUDA_DEVICE ?? '0'
    }

    for (const backend of gpuBackends) {
        const encoder = ENCODERS[backend]
        assert.ok(encoder, `unknown backend ${backend} in TEST_GPU`)

        for (const hardwareDecode of [false, true]) {
            const decode = hardwareDecode ? 'hardware decode' : 'software decode'

            for (const input of ['h264-8bits', 'h264-10bits', 'hevc-10bits']) {
                it(`${backend}, ${decode}, VOD of ${input} to 720p and 576p`, async t => {
                    if (!inputs[input]) return t.skip(`cannot create ${input} with this ffmpeg`)
                    const p = await loadPlugin(t, { mockSystem: false, storedSettings: { ...settings, 'hardware-decode': hardwareDecode } })

                    for (const resolution of [720, 576]) {
                        const encoderOptions = await p.vod(backend, { input: inputs[input], inputProbe: probe(inputs[input]), resolution, fps: 30, inputBitrate: 50_000_000 })
                        const output = join(dir, `${backend}-${hardwareDecode}-${input}-${resolution}.mp4`)
                        const args = vodCommand({ encoder, input: inputs[input], output, resolution, encoderOptions })
                        const result = run(FFMPEG, args)
                        const decodeLogs = [
                            ...p.spawnCalls.map(c => `probe: ${c.command} ${c.args.join(' ')} -> ${c.process.exitCode}`),
                            ...p.logs.filter(l => /^Hardware decode (of|test)/.test(l.message)).map(l => l.message.slice(0, 300))
                        ]
                        assert.equal(result.status, 0, `${exitReason(result)}: ffmpeg ${args.join(' ')}\n${result.stderr}\n${decodeLogs.join('\n')}`)

                        const video = probe(output).streams.find((s: any) => s.codec_type === 'video')
                        assert.equal(video.codec_name, 'h264')
                        assert.equal(video.profile, 'High')
                        assert.equal(video.pix_fmt, 'yuv420p')
                        assert.equal(video.height, resolution)
                        assert.equal(video.width % 2, 0)

                        const target = Number(encoderOptions.outputOptions!.find(o => o.startsWith('-b:v'))!.split(' ')[1])
                        assert.ok(Number(video.bit_rate) < target * 2, `bitrate ${video.bit_rate} is way above the target ${target}`)
                    }
                    for (const log of p.logs.filter(l => l.message.startsWith('Hardware decode'))) t.diagnostic(log.message)
                })
            }

            it(`${backend}, ${decode}, live with 1080p, 720p and 360p renditions`, async t => {
                const p = await loadPlugin(t, { mockSystem: false, storedSettings: { ...settings, 'hardware-decode': hardwareDecode } })
                const input = inputs['h264-8bits']
                const inputProbe = probe(input)
                const resolutions = [1080, 720, 360]
                const streams = []
                for (const [streamNum, resolution] of resolutions.entries()) {
                    streams.push({ resolution, encoderOptions: await p.live(backend, { input, inputProbe, resolution, fps: 30, streamNum, inputBitrate: 50_000_000 }) })
                }
                const outDir = mkdtempSync(join(dir, `live-${backend}-${hardwareDecode}-`))
                const args = liveCommand({ encoder, input, outDir, streams })
                const result = run(FFMPEG, args)
                assert.equal(result.status, 0, `${exitReason(result)}: ffmpeg ${args.join(' ')}\n${result.stderr}`)

                const files = readdirSync(outDir)
                assert.ok(files.includes('master.m3u8'))
                for (const [i, resolution] of resolutions.entries()) {
                    assert.ok(files.includes(`${i}.m3u8`), `playlist of stream ${i}`)
                    const segment = files.find(f => f.startsWith(`${i}-`) && f.endsWith('.ts'))
                    assert.ok(segment, `segment of stream ${i}`)
                    const video = probe(join(outDir, segment!)).streams.find((s: any) => s.codec_type === 'video')
                    assert.equal(video.codec_name, 'h264')
                    assert.equal(video.height, resolution)
                    assert.equal(video.profile, 'High')
                }
            })
        }
    }
})
