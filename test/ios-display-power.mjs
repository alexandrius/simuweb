import assert from 'node:assert/strict'
import { createDisplayPowerTracker } from '../public/ios/display-power.js'

const track = createDisplayPowerTracker()
assert.equal(track('Unrelated boot log\n'), null)
assert.equal(track('request_power_change fId 17 powerstate 1 fdisplaytype 0\n'), true)
assert.equal(track('request_power_change fId 17 power'), true)
assert.equal(track('state 0 fdisplaytype 0\n'), false)
assert.equal(track('Unrelated backlight message\n'), false)
assert.equal(track('request_power_change fId 17 powerstate 0\nrequest_power_change fId 17 powerstate 1\n'), true)
assert.equal(track('x'.repeat(5000)), true)
console.log('Display power tracking handles sleep, wake, split notifications and log rollover.')
