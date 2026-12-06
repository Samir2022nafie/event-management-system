import { ConfigService } from '@nestjs/config';
import { EmailService } from './email.service';

describe('EmailService', () => {
  it('sends base64 attachments in Brevo HTTP API payload', async () => {
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'BREVO_API_KEY') return 'xkeysib-test-key';
        if (key === 'BREVO_FROM') return 'Nexus <noreply@example.com>';
        return undefined;
      }),
    } as unknown as ConfigService;

    const emailService = new EmailService(config);
    const fetchSpy = jest.spyOn(global, 'fetch' as any).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ messageId: 'msg-123' }),
    } as any);

    const pngStub = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const res = await emailService.sendMail({
      to: 'attendee@example.com',
      subject: 'Ticket QR',
      html: '<p>See attached QR</p>',
      attachments: [
        {
          filename: 'nexus-qr-summit.png',
          content: pngStub,
          contentType: 'image/png',
        },
      ],
    });

    expect(res).toEqual({ success: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, options] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    const body = JSON.parse((options as any).body);
    expect(body.attachment).toEqual([
      {
        name: 'nexus-qr-summit.png',
        content: pngStub.toString('base64'),
      },
    ]);

    fetchSpy.mockRestore();
  });
});
