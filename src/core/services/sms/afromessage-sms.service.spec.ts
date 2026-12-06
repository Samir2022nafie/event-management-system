import { ConfigService } from '@nestjs/config';
import { AfroMessageSmsService } from './afromessage-sms.service';

describe('AfroMessageSmsService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('logs console fallback when AfroMessage rejects unverified recipients in non-production', async () => {
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'AFROMESSAGE_TOKEN') return 'test-afro-token';
        if (key === 'NODE_ENV') return 'development';
        return '';
      }),
    } as unknown as ConfigService;

    const smsService = new AfroMessageSmsService(configService);
    jest.spyOn(global, 'fetch' as any).mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        acknowledge: 'error',
        response: { errors: ['Recipient not allowed in trial mode'] },
      }),
    } as any);

    const warnSpy = jest.spyOn((smsService as any).logger, 'warn').mockImplementation(() => undefined);
    const errSpy = jest.spyOn((smsService as any).logger, 'error').mockImplementation(() => undefined);

    const result = await smsService.sendOtp('+251922334455', '654321');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Recipient not allowed');
    expect(errSpy).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('654321'));
  });

  it('redirects non-production SMS to AFROMESSAGE_DEV_REDIRECT_TO when set', async () => {
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'AFROMESSAGE_TOKEN') return 'test-afro-token';
        if (key === 'NODE_ENV') return 'development';
        if (key === 'AFROMESSAGE_DEV_REDIRECT_TO') return '+251911000000';
        return '';
      }),
    } as unknown as ConfigService;

    const smsService = new AfroMessageSmsService(configService);
    const fetchSpy = jest.spyOn(global, 'fetch' as any).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        acknowledge: 'success',
        response: { message_id: 'afro-msg-1' },
      }),
    } as any);

    const result = await smsService.sendSms({
      to: '+251922334455',
      message: 'Dear Alice, payment confirmed',
    });

    expect(result.success).toBe(true);
    expect(String(fetchSpy.mock.calls[0][0])).not.toContain('+Dear');
    expect(String(fetchSpy.mock.calls[0][0])).toContain('%20Dear%20Alice');
    const parsedUrl = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(parsedUrl.searchParams.get('to')).toBe('+251911000000');
    expect(parsedUrl.searchParams.get('message')).toBe(
      '[DEV -> +251922334455] Dear Alice, payment confirmed',
    );
  });

  it('surfaces plain-text HTTP 401 suspension message cleanly and logs console OTP fallback', async () => {
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'AFROMESSAGE_TOKEN') return '"test-afro-token"';
        if (key === 'NODE_ENV') return 'development';
        return '';
      }),
    } as unknown as ConfigService;

    const smsService = new AfroMessageSmsService(configService);
    jest.spyOn(global, 'fetch' as any).mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized (401-8) : Account is suspended. Please contact support.',
    } as any);

    const warnSpy = jest.spyOn((smsService as any).logger, 'warn').mockImplementation(() => undefined);
    const errSpy = jest.spyOn((smsService as any).logger, 'error').mockImplementation(() => undefined);

    const result = await smsService.sendOtp('+251937553695', '519772');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Unauthorized (401-8) : Account is suspended');
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('401-8'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('519772'));
  });
});
