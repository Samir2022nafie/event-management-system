import { ConfigService } from '@nestjs/config';
import { LocalAndroidSmsService } from './local-android-sms.service';

describe('LocalAndroidSmsService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sends SMS over local Wi-Fi using Basic auth to /message endpoint', async () => {
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'SMS_GATEWAY_URL') return 'http://192.168.8.105:8080';
        if (key === 'SMS_GATEWAY_USER') return 'smsuser';
        if (key === 'SMS_GATEWAY_PASS') return 'smspass';
        if (key === 'NODE_ENV') return 'development';
        return '';
      }),
    } as unknown as ConfigService;

    const service = new LocalAndroidSmsService(configService);
    const fetchSpy = jest.spyOn(global, 'fetch' as any).mockResolvedValueOnce({
      ok: true,
      status: 202,
      text: async () => JSON.stringify({ id: 'msg-local-1', state: 'Pending' }),
    } as any);

    const res = await service.sendOtp('+251937553695', '123456');
    expect(res.success).toBe(true);
    expect(res.messageId).toBe('msg-local-1');

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://192.168.8.105:8080/message');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('smsuser:smspass', 'utf8').toString('base64')}`,
    );
    expect(JSON.parse(String(init.body))).toEqual({
      textMessage: {
        text: 'Your Nexus verification code is: 123456. Do not share this code with anyone.',
      },
      phoneNumbers: ['+251937553695'],
    });
  });
});
