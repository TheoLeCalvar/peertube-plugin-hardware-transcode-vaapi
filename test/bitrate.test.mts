/**
 * Target bitrate: base bitrate per resolution tier, interpolated between tiers, scaled with the FPS,
 * capped by the input bitrate.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin, VENDOR_INTEL, type BackendName } from './helpers/plugin.mts'

const DEFAULT_BITRATES: Record<number, number> = {
    0: 64_000,
    144: 320_000,
    240: 500_000,
    360: 780_000,
    480: 1_500_000,
    720: 2_800_000,
    1080: 5_200_000,
    1440: 10_000_000,
    2160: 22_000_000
}

/** -b:v value of the VOD options */
async function bitrate(p: Awaited<ReturnType<typeof loadPlugin>>, params: Record<string, number | undefined>, backend: BackendName = 'vaapi') {
    const options = (await p.vod(backend, params)).outputOptions!
    const value = options.find(o => o.startsWith('-b:v '))!.split(' ')[1]
    const bufsize = options.find(o => o.startsWith('-bufsize:v '))!.split(' ')[1]
    assert.equal(Number(bufsize), 2 * Number(value), '-bufsize is twice the bitrate')
    if (backend === 'nvenc') {
        assert.equal(options.find(o => o.startsWith('-maxrate:v '))!.split(' ')[1], value, 'nvenc -maxrate is the bitrate')
    }
    return Number(value)
}

describe('target bitrate', () => {
    for (const [resolution, expected] of Object.entries(DEFAULT_BITRATES)) {
        it(`${resolution}p at 30 FPS uses the default base bitrate ${expected}`, async t => {
            const p = await loadPlugin(t, { vendors: { renderD128: VENDOR_INTEL } })
            for (const backend of ['vaapi', 'nvenc'] as const) {
                assert.equal(await bitrate(p, { resolution: Number(resolution), fps: 30 }, backend), expected)
            }
        })
    }

    it('scales linearly with the FPS: x1.4 at 60 FPS', async t => {
        const p = await loadPlugin(t)
        // floating point: 2800000 * 1.4 = 3919999.9999..., floored
        assert.ok(Math.abs(await bitrate(p, { resolution: 720, fps: 60 }) - 3_920_000) <= 1)
        assert.equal(await bitrate(p, { resolution: 1080, fps: 60 }), 7_280_000)
        assert.equal(await bitrate(p, { resolution: 720, fps: 45 }), 3_360_000)
        assert.equal(await bitrate(p, { resolution: 720, fps: 10 }), 2_053_333)
    })

    it('always produces an integer, even with fractional FPS', async t => {
        const p = await loadPlugin(t)
        for (const fps of [23.976, 29.97, 59.94]) {
            assert.ok(Number.isInteger(await bitrate(p, { resolution: 1080, fps })), `fps ${fps}`)
        }
    })

    it('is capped by the input bitrate', async t => {
        const p = await loadPlugin(t)
        assert.equal(await bitrate(p, { resolution: 1080, fps: 30, inputBitrate: 1_234_567 }), 1_234_567)
        assert.equal(await bitrate(p, { resolution: 1080, fps: 30, inputBitrate: 5_200_001 }), 5_200_000)
    })

    it('ignores an undefined input bitrate', async t => {
        const p = await loadPlugin(t)
        assert.equal(await bitrate(p, { resolution: 1080, fps: 30, inputBitrate: undefined }), 5_200_000)
    });

    it('is the same for VOD and live', async t => {
        const p = await loadPlugin(t)
        for (const backend of ['vaapi', 'nvenc'] as const) {
            const live = (await p.live(backend, { resolution: 1080, fps: 60, streamNum: 0 })).outputOptions!
            assert.ok(live.includes('-b:v:0 7280000'), backend)
            assert.ok(live.includes('-bufsize:v:0 14560000'), backend)
        }
    })
})

describe('resolutions between the tiers (0.5.1 regression)', () => {
    it('interpolates linearly between the surrounding tiers', async t => {
        const p = await loadPlugin(t)
        // 576p: 40% of the way from 480p to 720p
        assert.equal(await bitrate(p, { resolution: 576, fps: 30 }), 2_020_000)
        // cropped / ultrawide 4K kept at its original height, halfway between 1440p and 4K
        assert.equal(await bitrate(p, { resolution: 1800, fps: 30 }), 16_000_000)
        assert.equal(await bitrate(p, { resolution: 1800, fps: 60 }), 22_400_000)
    })

    it('never sends a 0 or missing bitrate, for any height', async t => {
        const p = await loadPlugin(t)
        for (let resolution = 1; resolution <= 4320; resolution += 37) {
            for (const backend of ['vaapi', 'nvenc'] as const) {
                const value = await bitrate(p, { resolution, fps: 30 }, backend)
                assert.ok(value >= 320_000 && value <= 22_000_000, `${resolution}p: ${value}`)
            }
        }
    })

    it('is monotonic in the resolution', async t => {
        const p = await loadPlugin(t)
        let previous = 0
        for (let resolution = 144; resolution <= 2160; resolution += 8) {
            const value = await bitrate(p, { resolution, fps: 30 })
            assert.ok(value >= previous, `${resolution}p: ${value} < ${previous}`)
            previous = value
        }
    })

    it('clamps to the lowest tier below 144p and to the highest above 4K', async t => {
        const p = await loadPlugin(t)
        assert.equal(await bitrate(p, { resolution: 100, fps: 30 }), 320_000)
        assert.equal(await bitrate(p, { resolution: 4320, fps: 30 }), 22_000_000)
    })

    it('does not interpolate with the audio only bitrate', async t => {
        const p = await loadPlugin(t)
        assert.equal(await bitrate(p, { resolution: 72, fps: 30 }), 320_000)
    })

    it('interpolates between the configured bitrates, not the defaults', async t => {
        const p = await loadPlugin(t, { storedSettings: { 'base-bitrate-480': '1000000', 'base-bitrate-720': '2000000' } })
        assert.equal(await bitrate(p, { resolution: 576, fps: 30 }), 1_400_000)
    })
})
