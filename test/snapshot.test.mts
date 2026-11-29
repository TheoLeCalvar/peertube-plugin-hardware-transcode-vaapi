/**
 * Regression net: the options of every combination of backend, decode mode, quality, VAAPI vendor and
 * job type are compared to test/__snapshots__. Any change of the generated options fails here: check
 * the diff, then update the snapshot with `npm run test:update-snapshots` if the change is intended.
 */
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { loadPlugin, VENDOR_AMD, VENDOR_INTEL } from './helpers/plugin.mts'

const SNAPSHOT = new URL('./__snapshots__/encoder-options.json', import.meta.url)
const UPDATE = process.env.UPDATE_SNAPSHOTS === '1'

it('encoder options match the snapshot', async t => {
    const actual: Record<string, unknown> = {}

    for (const vendor of [VENDOR_INTEL, VENDOR_AMD, 'unknown']) {
        for (const hardwareDecode of [false, true]) {
            for (const quality of ['quality', 'balanced', 'speed', 'driver-default']) {
                const p = await loadPlugin(t, {
                    storedSettings: { 'hardware-decode': hardwareDecode, quality },
                    vendors: vendor === 'unknown' ? {} : { renderD128: vendor }
                })
                for (const backend of ['vaapi', 'nvenc'] as const) {
                    // nvenc does not depend on the VAAPI vendor
                    if (backend === 'nvenc' && vendor !== VENDOR_INTEL) continue
                    const prefix = `${backend} ${backend === 'vaapi' ? `vendor=${vendor} ` : ''}decode=${hardwareDecode ? 'hw' : 'sw'} quality=${quality}`

                    for (const [resolution, fps] of [[1080, 30], [720, 60], [576, 25]]) {
                        actual[`${prefix} vod ${resolution}p${fps}`] = await p.vod(backend, { resolution, fps })
                    }
                    // a live with three renditions
                    for (const [streamNum, resolution] of [1080, 720, 360].entries()) {
                        actual[`${prefix} live stream ${streamNum} ${resolution}p30`] = await p.live(backend, { resolution, fps: 30, streamNum })
                    }
                }
            }
        }
    }

    if (UPDATE) {
        mkdirSync(new URL('.', SNAPSHOT), { recursive: true })
        writeFileSync(SNAPSHOT, JSON.stringify(actual, null, 2) + '\n')
        t.diagnostic('snapshot updated')
        return
    }

    let expected
    try {
        expected = JSON.parse(readFileSync(SNAPSHOT, 'utf8'))
    } catch {
        assert.fail('missing snapshot, run `npm run test:update-snapshots`')
    }
    assert.deepEqual(actual, expected)
})
