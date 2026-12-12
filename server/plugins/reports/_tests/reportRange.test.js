import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { formatInTimeZone } from 'date-fns-tz';
import { resolveRange } from '../reportRange.js';

export const lab = Lab.script();
const { describe, it } = lab;

const LA = 'America/Los_Angeles';
const localTime = (d, tz = LA) => formatInTimeZone(d, tz, 'yyyy-MM-dd HH:mm');
const DAY = 24 * 60 * 60 * 1000;

describe('resolveRange', () => {
    // 2026-12-11 10:00 in Los Angeles (PST, UTC-8)
    const now = new Date('2026-12-11T18:00:00Z');

    it('makes 30 whole local days ending with today', () => {
        const r = resolveRange({ key: '30d', timezone: LA, now });

        expect(localTime(r.to)).to.equal('2026-12-12 00:00');
        expect(localTime(r.from)).to.equal('2026-11-12 00:00');
        expect(r.to.toISOString()).to.equal('2026-12-12T08:00:00.000Z');
        expect(r.previous.to).to.equal(r.from);
        expect(localTime(r.previous.from)).to.equal('2026-10-13 00:00');
    });

    it('puts an order at 11:30 pm local on the last day inside the range', () => {
        const r = resolveRange({ key: '30d', timezone: LA, now });
        const lateOrder = new Date('2026-12-12T07:30:00Z'); // Dec 11, 23:30 PST

        expect(lateOrder >= r.from && lateOrder < r.to).to.be.true();
    });

    it('spans 30 local days across the November DST change', () => {
        // The 30 days before 2026-11-20 include 2026-11-01, when LA falls back an hour
        const r = resolveRange({ key: '30d', timezone: LA, now: new Date('2026-11-20T20:00:00Z') });

        expect(localTime(r.from)).to.equal('2026-10-22 00:00');
        expect(localTime(r.to)).to.equal('2026-11-21 00:00');
        // 30 days plus the extra hour gained when clocks went back
        expect(r.to - r.from).to.equal(30 * DAY + 60 * 60 * 1000);
    });

    it('makes 90-day ranges and their previous period the same way', () => {
        const r = resolveRange({ key: '90d', timezone: LA, now });

        expect(localTime(r.from)).to.equal('2026-09-13 00:00');
        expect(localTime(r.previous.from)).to.equal('2026-06-15 00:00');
    });

    it('starts "all" at the local day of the first activity, with no previous period', () => {
        const r = resolveRange({ key: 'all', timezone: LA, now, firstActivityAt: new Date('2026-08-03T02:15:00Z') });

        expect(localTime(r.from)).to.equal('2026-08-02 00:00'); // Aug 2, 19:15 PDT
        expect(r.previous).to.be.null();
    });

    it('starts "all" at today when the shop has no activity yet', () => {
        const r = resolveRange({ key: 'all', timezone: LA, now });

        expect(localTime(r.from)).to.equal('2026-12-11 00:00');
    });

    it('falls back to Los Angeles for an unknown or missing time zone', () => {
        expect(resolveRange({ key: '30d', timezone: 'Mars/Olympus', now }).timezone).to.equal(LA);
        expect(resolveRange({ key: '30d', timezone: null, now }).timezone).to.equal(LA);
    });

    it('uses the shop\'s own zone when it is not Los Angeles', () => {
        const r = resolveRange({ key: '30d', timezone: 'America/New_York', now });

        expect(r.to.toISOString()).to.equal('2026-12-12T05:00:00.000Z');
    });

    it('rejects an unknown range key', () => {
        expect(() => resolveRange({ key: '7d', timezone: LA, now })).to.throw();
    });
});
