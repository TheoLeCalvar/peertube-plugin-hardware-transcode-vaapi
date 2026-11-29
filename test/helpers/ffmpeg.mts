/**
 * ffmpeg helpers: capabilities of the installed ffmpeg, and commands built the way PeerTube builds them
 * from the plugin's EncoderOptions (packages/ffmpeg/src/ffmpeg-vod.ts, ffmpeg-live.ts, shared/presets.ts).
 */
import type { EncoderOptions } from '@peertube/peertube-types'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
export const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'

export function run(command: string, args: string[], timeout = 120_000) {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 })
    return { status: result.status, signal: result.signal, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error }
}

export function hasFfmpeg() {
    return run(FFMPEG, ['-version']).status === 0
}

const helpCache = new Map<string, string>()
function ffmpegHelp(...args: string[]) {
    const key = args.join(' ')
    if (!helpCache.has(key)) helpCache.set(key, run(FFMPEG, ['-hide_banner', ...args]).stdout)
    return helpCache.get(key)!
}

/** Names listed by `ffmpeg -encoders`, `-filters`, `-hwaccels`, `-pix_fmts` */
export function encoders() { return new Set([...ffmpegHelp('-encoders').matchAll(/^ [VAS][.\w]{5} (\S+)/gm)].map(m => m[1])) }
export function filters() { return new Set([...ffmpegHelp('-filters').matchAll(/^ [.\w]{2,3} (\S+)\s+\S+->\S+/gm)].map(m => m[1])) }
export function hwaccels() { return new Set(ffmpegHelp('-hwaccels').split('\n').slice(1).map(l => l.trim()).filter(Boolean)) }
export function pixelFormats() { return new Set([...ffmpegHelp('-pix_fmts').matchAll(/^[.\w]{5} (\S+)/gm)].map(m => m[1])) }

export interface AVOption {
    type: string
    /** named constants accepted as value */
    constants: Set<string>
}

/**
 * Parse an AVOptions help listing (`-h encoder=x`, `-h filter=x`, `-h full`):
 *   -preset            <int>        E..V....... Set the encoding preset
 *      p1              12           E..V....... fastest (lowest quality)
 */
export function parseAVOptions(help: string): Map<string, AVOption> {
    const options = new Map<string, AVOption>()
    let current: AVOption | undefined
    for (const line of help.split('\n')) {
        const option = /^ {2,3}-?([\w-]+)\s+<(\w+)>/.exec(line)
        if (option) {
            // the same name can be listed by several components (`-h full`), merge them
            current = options.get(option[1]) ?? { type: option[2], constants: new Set() }
            options.set(option[1], current)
            continue
        }
        const constant = /^     (\S+)\s+(-?\d+|\S+)?\s+[.A-Z]{6,}/.exec(line)
        if (constant && current) current.constants.add(constant[1])
        else if (!/^\s/.test(line)) current = undefined
    }
    return options
}

export function encoderOptions(encoder: string) { return parseAVOptions(ffmpegHelp('-h', `encoder=${encoder}`)) }
export function filterOptions(filter: string) { return parseAVOptions(ffmpegHelp('-h', `filter=${filter}`)) }

/** Options of the ffmpeg CLI (-hwaccel, -vaapi_device, -r, ...) and generic codec options (-b, -bufsize, -g, ...) */
export function globalOptions() {
    const help = ffmpegHelp('-h', 'full')
    const cli = new Set([...help.matchAll(/^-([\w]+)(?:\[:<stream_spec>\])?[ \t]/gm)].map(m => m[1]))
    const codec = parseAVOptions(help.slice(help.indexOf('AVCodecContext AVOptions:'), help.indexOf('\n\n', help.indexOf('AVCodecContext AVOptions:'))))
    return { cli, codec }
}

/** "-b:v:0 2800000" -> { name: 'b', specifier: 'v:0', value: '2800000' } */
export function parseOption(option: string) {
    const [flag, ...rest] = option.split(' ')
    const [name, ...specifier] = flag.slice(1).split(':')
    return { name, specifier: specifier.join(':'), value: rest.join(' ') }
}

/** fluent-ffmpeg splits each option on its first space */
function splitOptions(options: string[] = []) {
    return options.flatMap(option => {
        const index = option.indexOf(' ')
        return index === -1 ? [option] : [option.slice(0, index), option.slice(index + 1)]
    })
}

export function scaleFilter(options: EncoderOptions) {
    return options.scaleFilter?.name ?? 'scale'
}

/** PeerTube's VOD 'video' transcoding (web video / HLS rendition), video only */
export function vodCommand(options: { encoder: string, input: string, output: string, resolution: number, encoderOptions: EncoderOptions }) {
    const { encoder, input, output, resolution, encoderOptions: result } = options
    return [
        '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
        ...splitOptions(result.inputOptions),
        '-i', input,
        '-an',
        '-f', 'mp4', '-movflags', 'faststart',
        // addDefaultEncoderGlobalParams
        '-max_muxing_queue_size', '1024', '-map_metadata', '-1', '-pix_fmt', 'yuv420p',
        '-c:v', encoder,
        '-vf', `${scaleFilter(result)}=w=-2:h=${resolution}`,
        ...splitOptions(result.outputOptions),
        output
    ]
}

/** PeerTube's live transcoding to HLS, one output stream per rendition, video only */
export function liveCommand(options: { encoder: string, input: string, outDir: string, streams: { resolution: number, encoderOptions: EncoderOptions }[] }) {
    const { encoder, input, outDir, streams } = options
    const complexFilter = [
        `[v:0]split=${streams.length}${streams.map(s => `[vtemp${s.resolution}]`).join('')}`,
        ...streams.map(s => `[vtemp${s.resolution}]${scaleFilter(s.encoderOptions)}=w=-2:h=${s.resolution}[vout${s.resolution}]`)
    ].join(';')

    return [
        '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
        ...streams.flatMap(s => splitOptions(s.encoderOptions.inputOptions)),
        '-i', input,
        '-sc_threshold', '0',
        '-max_muxing_queue_size', '1024', '-map_metadata', '-1', '-pix_fmt', 'yuv420p',
        ...streams.flatMap((s, streamNum) => [
            '-map', `[vout${s.resolution}]`,
            `-c:v:${streamNum}`, encoder,
            ...splitOptions(s.encoderOptions.outputOptions)
        ]),
        '-filter_complex', complexFilter,
        '-hls_time', '2', '-hls_list_size', '0',
        '-hls_segment_filename', join(outDir, '%v-%06d.ts'),
        '-master_pl_name', 'master.m3u8',
        '-var_stream_map', streams.map((_, i) => `v:${i}`).join(' '),
        '-f', 'hls', join(outDir, '%v.m3u8')
    ]
}

export function probe(file: string) {
    const result = run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file])
    if (result.status !== 0) throw new Error(`ffprobe ${file} failed: ${result.stderr}`)
    return JSON.parse(result.stdout)
}
