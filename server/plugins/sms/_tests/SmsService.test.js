import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { isSmsConfigured, normalizePhone, sendSms, setSmsClient, smsNumber, statusCallbackUrl } from '../SmsService.js';

export const lab = Lab.script();
const { describe, it, afterEach } = lab;

describe('SmsService', () => {
    afterEach(() => setSmsClient(null));

    it('normalizes US and international numbers to E.164, and rejects junk', () => {
        expect(normalizePhone('(555) 555-0123')).to.equal('+15555550123');
        expect(normalizePhone('1-555-555-0123')).to.equal('+15555550123');
        expect(normalizePhone('+44 20 7946 0958')).to.equal('+442079460958');
        expect(normalizePhone('555-0123')).to.be.null();
        expect(normalizePhone(null)).to.be.null();
    });

    it('is configured only with credentials and a sender', () => {
        expect(isSmsConfigured({})).to.be.false();
        expect(isSmsConfigured({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't' })).to.be.false();
        expect(isSmsConfigured({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM_NUMBER: '+15555550100' })).to.be.true();
        expect(isSmsConfigured({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_MESSAGING_SERVICE_SID: 'MG1' })).to.be.true();
    });

    it('asks for delivery reports next to the reply webhook, and only when it is set', () => {
        expect(statusCallbackUrl({ TWILIO_INBOUND_URL: 'https://api.example.com/api/v1/sms/inbound' })).to.equal('https://api.example.com/api/v1/sms/status');
        expect(statusCallbackUrl({ TWILIO_INBOUND_URL: 'https://api.example.com/hooks/twilio' })).to.be.null();
        expect(statusCallbackUrl({})).to.be.null();
    });

    it('shows the number customers text only when texting is on', () => {
        const env = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_MESSAGING_SERVICE_SID: 'MG1' };

        expect(smsNumber({ ...env, TWILIO_FROM_NUMBER: '(530) 460-4662' })).to.equal('+15304604662');
        expect(smsNumber(env)).to.be.null();
        expect(smsNumber({ TWILIO_FROM_NUMBER: '+15304604662' })).to.be.null();
    });

    it('sends to the normalized number, and refuses an unusable one', async () => {
        const sent = [];
        setSmsClient({ send: async (msg) => { sent.push(msg); return { sid: 'SM1' }; } });

        await sendSms({ to: '555.555.0123', body: 'Hi' });
        await expect(sendSms({ to: '12', body: 'Hi' })).to.reject('Not a usable phone number');

        expect(sent).to.equal([{ to: '+15555550123', body: 'Hi' }]);
    });

    it('refuses to send when Twilio is not configured', async () => {
        const saved = { ...process.env };
        delete process.env.TWILIO_ACCOUNT_SID;

        try {
            await expect(sendSms({ to: '5555550123', body: 'Hi' })).to.reject('Texting is not configured');
        }
        finally {
            process.env = saved;
        }
    });
});
