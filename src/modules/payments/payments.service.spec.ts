import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BadRequestException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PrismaService } from '@/core/database/prisma.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';

describe('PaymentsService', () => {
  let service: PaymentsService;

  const eventId = '66666666-6666-6666-6666-666666666666';
  const userId = '22222222-2222-2222-2222-222222222222';
  const adminId = '33333333-3333-3333-3333-333333333333';
  const communityId = '55555555-5555-5555-5555-555555555555';
  const paymentId = '77777777-7777-7777-7777-777777777777';

  const mockPrismaService: any = {
    events: { findFirst: jest.fn() },
    users: { findFirst: jest.fn() },
    communities: { findFirst: jest.fn(), update: jest.fn() },
    community_members: { findUnique: jest.fn() },
    event_bans: { findUnique: jest.fn() },
    event_participants: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), upsert: jest.fn() },
    event_payments: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const mockNotificationsService = {
    createAndDispatchNotification: jest.fn().mockResolvedValue(null),
  };

  const mockSmsService = {
    sendSms: jest.fn().mockResolvedValue({ success: true, messageId: 'sms-1' }),
    sendOtp: jest.fn().mockResolvedValue({ success: true, messageId: 'sms-otp-1' }),
  };

  const mockEmailService = {
    sendMail: jest.fn().mockResolvedValue({ success: true }),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: NotificationsService, useValue: mockNotificationsService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'encryption.secret') return 'test-secret-key';
              if (key === 'chapa.secretKey') return 'CHASECK_TEST-valid-test-key';
              if (key === 'chapa.baseUrl') return 'https://api.chapa.co';
              return undefined;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<PaymentsService>(PaymentsService);
  });

  it('generates and verifies signed QR tokens tying payment, event, user, and txRef', () => {
    const token = service.generateQrToken({
      v: 1,
      pid: paymentId,
      eid: eventId,
      uid: userId,
      ref: 'nx-test-123',
    });

    expect(token.startsWith('NEXUS1.')).toBe(true);
    const decoded = service.verifyQrToken(token);
    expect(decoded).toEqual({
      v: 1,
      pid: paymentId,
      eid: eventId,
      uid: userId,
      ref: 'nx-test-123',
    });

    // Tampered token must fail verification
    const tampered = `${token.slice(0, -4)}AAAA`;
    expect(service.verifyQrToken(tampered)).toBeNull();
  });

  it('rejects gate check-in if attendee canceled RSVP after paying', async () => {
    const token = service.generateQrToken({
      v: 1,
      pid: paymentId,
      eid: eventId,
      uid: userId,
      ref: 'nx-test-123',
    });

    mockPrismaService.events.findFirst.mockResolvedValueOnce({
      id: eventId,
      title: 'Paid Tech Summit',
      community: { id: communityId, name: 'Tech', slug: 'tech', creator_id: adminId },
    });
    mockPrismaService.event_payments.findUnique.mockResolvedValueOnce({
      id: paymentId,
      event_id: eventId,
      user_id: userId,
      tx_ref: 'nx-test-123',
      amount: 500,
      currency: 'ETB',
      status: 'paid',
      checked_in_at: null,
      user: { id: userId, username: 'alice' },
    });
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_participants.findUnique.mockResolvedValueOnce(null);

    await expect(service.checkInEventTicket(eventId, adminId, token)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('approves gate check-in for paid active participant and flags repeat scans', async () => {
    const token = service.generateQrToken({
      v: 1,
      pid: paymentId,
      eid: eventId,
      uid: userId,
      ref: 'nx-test-123',
    });

    const eventObj = {
      id: eventId,
      title: 'Paid Tech Summit',
      community: { id: communityId, name: 'Tech', slug: 'tech', creator_id: adminId },
    };

    const paymentObj = {
      id: paymentId,
      event_id: eventId,
      user_id: userId,
      tx_ref: 'nx-test-123',
      amount: 500,
      currency: 'ETB',
      status: 'paid',
      qr_token: token,
      checked_in_at: null,
      user: { id: userId, username: 'alice' },
    };

    // First scan
    mockPrismaService.events.findFirst.mockResolvedValueOnce(eventObj);
    mockPrismaService.event_payments.findUnique
      .mockResolvedValueOnce(paymentObj)
      .mockResolvedValueOnce({ ...paymentObj, checked_in_at: new Date() });
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_participants.findUnique.mockResolvedValueOnce({
      event_id: eventId,
      user_id: userId,
    });
    mockPrismaService.event_payments.updateMany.mockResolvedValueOnce({ count: 1 });

    const firstRes = await service.checkInEventTicket(eventId, adminId, token);
    expect(firstRes.status).toBe('checked_in');
    expect(firstRes.alreadyCheckedIn).toBe(false);

    // Repeat scan
    mockPrismaService.events.findFirst.mockResolvedValueOnce(eventObj);
    mockPrismaService.event_payments.findUnique.mockResolvedValueOnce({
      ...paymentObj,
      checked_in_at: new Date('2026-12-24T15:00:00.000Z'),
    });
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_participants.findUnique.mockResolvedValueOnce({
      event_id: eventId,
      user_id: userId,
    });

    const secondRes = await service.checkInEventTicket(eventId, adminId, token);
    expect(secondRes.status).toBe('already_checked_in');
    expect(secondRes.alreadyCheckedIn).toBe(true);
  });

  it('rejects a Chapa public key (_PUB_) placed in CHAPA_SECRET_KEY', async () => {
    const pubService = new PaymentsService(
      mockPrismaService,
      {
        get: jest.fn((key: string) => {
          if (key === 'chapa.secretKey') return 'CHAPA_TEST_PUB_123456';
          if (key === 'chapa.baseUrl') return 'https://api.chapa.global';
          return undefined;
        }),
      } as any,
      mockNotificationsService as any,
    );

    await expect(pubService.initializeEventPayment(eventId, userId)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('initializes and verifies Chapa Global v2 payments using minor units', async () => {
    const v2Service = new PaymentsService(
      mockPrismaService,
      {
        get: jest.fn((key: string) => {
          if (key === 'encryption.secret') return 'test-secret-key';
          if (key === 'chapa.secretKey') return 'CHAPA_TEST_SEC_123456';
          if (key === 'chapa.baseUrl') return 'https://api.chapa.co';
          return undefined;
        }),
      } as any,
      mockNotificationsService as any,
    );

    mockPrismaService.events.findFirst.mockResolvedValueOnce({
      id: eventId,
      title: 'Tech Gala',
      approval_status: 'approved',
      price: 500,
      currency: 'ETB',
      max_participants: null,
      community: { id: communityId, creator_id: adminId, is_private: false },
    });
    mockPrismaService.users.findFirst.mockResolvedValueOnce({
      id: userId,
      username: 'alice',
      email: 'alice@example.com',
      first_name: 'Alice',
      last_name: 'Tesfaye',
    });
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.findFirst.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.create.mockImplementationOnce(async ({ data }: any) => ({
      ...data,
      created_at: new Date(),
    }));

    const fetchSpy = jest.spyOn(global, 'fetch' as any).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: 'success',
        data: {
          checkout_url: 'https://checkout.chapa.global/checkout/123',
          payment_reference: 'CH0Vn2VASWCi',
        },
      }),
    } as any);

    const init = await v2Service.initializeEventPayment(eventId, userId, 'http://192.168.8.100:3000');
    expect(init.checkoutUrl).toBe('https://checkout.chapa.global/checkout/123');
    expect(init.txRef).toBeDefined();
    expect(init.txRef!.length).toBeLessThanOrEqual(20);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.chapa.global/v2/payments/hosted',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"amount":50000'),
      }),
    );
    const [, sentOptions] = fetchSpy.mock.calls[0];
    const parsedBody = JSON.parse((sentOptions as any).body);
    expect(parsedBody.merchant_reference).toBe(init.txRef);
    expect(parsedBody.return_url).toBeUndefined();
    expect(parsedBody.preferred_payment_methods).toEqual(['telebirr', 'test']);

    fetchSpy.mockRestore();
  });

  it('routes event payments to community owner subaccount and skips confirmation SMS on verify', async () => {
    const payoutService = new PaymentsService(
      mockPrismaService,
      {
        get: jest.fn((key: string) => {
          if (key === 'encryption.secret') return 'test-secret-key';
          if (key === 'chapa.secretKey') return 'CHAPA_TEST_SEC_123456';
          if (key === 'chapa.baseUrl') return 'https://api.chapa.global';
          return undefined;
        }),
      } as any,
      mockNotificationsService as any,
      mockSmsService as any,
      mockEmailService as any,
    );

    mockPrismaService.events.findFirst.mockResolvedValueOnce({
      id: eventId,
      creator_id: adminId,
      title: 'Addis Tech Meetup',
      starts_at: new Date('2026-12-30T14:00:00.000Z'),
      approval_status: 'approved',
      price: 250,
      currency: 'ETB',
      max_participants: null,
      community: {
        id: communityId,
        slug: 'tech',
        creator_id: adminId,
        is_private: false,
        platform_fee_percent: 0,
        chapa_subaccount_ref: 'subaccount_owner_123',
        owner: {
          id: adminId,
          phone_number: '+251911223344',
        },
      },
    });
    mockPrismaService.users.findFirst.mockResolvedValueOnce({
      id: userId,
      username: 'alice',
      email: 'alice@example.com',
      phone_number: '+251922334455',
      first_name: 'Alice',
      last_name: 'Tesfaye',
    });
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.findFirst.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.create.mockImplementationOnce(async ({ data }: any) => ({
      ...data,
      created_at: new Date(),
    }));

    const fetchSpy = jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'success',
          data: {
            checkout_url: 'https://checkout.chapa.global/checkout/split-1',
            payment_reference: 'CH_SPLIT_1',
          },
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'success',
          data: {
            status: 'succeeded',
            amount: 25000,
            currency: 'ETB',
            chapa_reference: 'CH_SPLIT_1',
          },
        }),
      } as any);

    const init = await payoutService.initializeEventPayment(eventId, userId, undefined, undefined, 'telebirr');
    expect(init.chapaSubaccountRef).toBe('subaccount_owner_123');
    expect(init.ownerShareAmount).toBe(250);

    const [, initOpts] = fetchSpy.mock.calls[0];
    const initBody = JSON.parse((initOpts as any).body);
    expect(initBody.subaccounts).toEqual([
      {
        subaccount_reference: 'subaccount_owner_123',
        split_type: 'percentage',
        split_value: 100,
      },
    ]);
    expect(initBody.preferred_payment_methods).toEqual(['telebirr', 'test']);

    // Now verify payment & assert SMS sent
    mockPrismaService.event_payments.findUnique.mockResolvedValueOnce({
      id: paymentId,
      event_id: eventId,
      user_id: userId,
      tx_ref: init.txRef,
      provider_ref: 'CH_SPLIT_1',
      amount: 250,
      currency: 'ETB',
      status: 'pending',
      owner_share_amount: 250,
      event: {
        id: eventId,
        creator_id: adminId,
        title: 'Addis Tech Meetup',
        starts_at: new Date('2026-12-30T14:00:00.000Z'),
        location: { place_name: 'Millennium Hall' },
        community: {
          id: communityId,
          name: 'Addis Tech',
          slug: 'tech',
          creator_id: adminId,
          owner: { name: 'Abebe Bikila' },
        },
      },
      user: {
        id: userId,
        username: 'alice',
        first_name: 'Alice',
        email: 'alice@example.com',
        phone_number: '+251922334455',
      },
    });
    mockPrismaService.$transaction.mockImplementationOnce(async (cb: any) =>
      cb({
        event_payments: {
          findUnique: jest.fn().mockResolvedValueOnce({ status: 'pending' }),
          update: jest.fn().mockResolvedValueOnce({
            id: paymentId,
            event_id: eventId,
            user_id: userId,
            tx_ref: init.txRef,
            provider_ref: 'CH_SPLIT_1',
            amount: 250,
            currency: 'ETB',
            status: 'paid',
            qr_token: 'NEXUS1.mock',
            owner_share_amount: 250,
            paid_at: new Date('2026-12-28T16:15:00.000Z'),
          }),
        },
        event_participants: {
          upsert: jest.fn().mockResolvedValueOnce({}),
        },
      }),
    );

    const verified = await payoutService.verifyChapaPayment(init.txRef!, userId);
    expect(verified.verified).toBe(true);
    expect(mockNotificationsService.createAndDispatchNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId,
        title: 'Chapa Receipt & Ticket Confirmed',
        message: expect.stringContaining('Millennium Hall'),
      }),
    );
    expect(mockSmsService.sendSms).not.toHaveBeenCalled();
    expect(mockEmailService.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'alice@example.com',
        subject: 'Nexus Ticket Receipt — Addis Tech Meetup (250 ETB)',
        text: expect.stringContaining('CH_SPLIT_1'),
        attachments: [
          expect.objectContaining({
            filename: 'nexus-qr-addis-tech-meetup.png',
            contentType: 'image/png',
            content: expect.any(Buffer),
          }),
        ],
      }),
    );
    const emailCallArg = mockEmailService.sendMail.mock.calls[0][0];
    expect(emailCallArg.attachments[0].content.subarray(0, 4).toString('hex')).toBe('89504e47');

    fetchSpy.mockRestore();
  }, 15000);

  it('skips circular Chapa subaccount split and flags selfPayoutDetected when buyer phone matches owner payout wallet', async () => {
    const payoutService = new PaymentsService(
      mockPrismaService,
      {
        get: jest.fn((key: string) => {
          if (key === 'encryption.secret') return 'test-secret-key';
          if (key === 'chapa.secretKey') return 'CHAPA_TEST_SEC_123456';
          if (key === 'chapa.baseUrl') return 'https://api.chapa.global';
          return undefined;
        }),
      } as any,
      mockNotificationsService as any,
      mockSmsService as any,
      mockEmailService as any,
    );

    mockPrismaService.events.findFirst.mockResolvedValueOnce({
      id: eventId,
      creator_id: adminId,
      title: 'Owner Self-Pay Event',
      starts_at: new Date('2026-12-30T14:00:00.000Z'),
      approval_status: 'approved',
      price: 100,
      currency: 'ETB',
      max_participants: null,
      community: {
        id: communityId,
        slug: 'tech',
        creator_id: adminId,
        is_private: false,
        platform_fee_percent: 0,
        payout_bank_slug: 'telebirr',
        payout_account_number: '0911223344',
        chapa_subaccount_ref: 'subaccount_owner_123',
        owner: { id: adminId, phone_number: '+251911223344' },
      },
    });
    mockPrismaService.users.findFirst.mockResolvedValueOnce({
      id: userId,
      username: 'friend_with_owner_phone',
      email: 'friend@example.com',
      phone_number: '+251911223344',
      first_name: 'Friend',
      last_name: 'User',
    });
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.findFirst.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.create.mockImplementationOnce(async ({ data }: any) => ({
      ...data,
      created_at: new Date(),
    }));

    const fetchSpy = jest.spyOn(global, 'fetch' as any).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        status: 'success',
        data: {
          checkout_url: 'https://checkout.chapa.global/checkout/self-fallback',
          payment_reference: 'CH_SELF_1',
        },
      }),
    } as any);

    const init = await payoutService.initializeEventPayment(eventId, userId);
    expect(init.selfPayoutDetected).toBe(true);
    expect(init.chapaSubaccountRef).toBeNull();

    const [, opts] = fetchSpy.mock.calls[0];
    const sent = JSON.parse((opts as any).body);
    expect(sent.subaccounts).toBeUndefined();

    fetchSpy.mockRestore();
  });

  it('issues an owner complimentary QR pass without circular Chapa fees', async () => {
    const compService = new PaymentsService(
      mockPrismaService,
      {
        get: jest.fn((key: string) => {
          if (key === 'encryption.secret') return 'test-secret-key';
          if (key === 'chapa.secretKey') return 'CHAPA_TEST_SEC_123456';
          if (key === 'chapa.baseUrl') return 'https://api.chapa.global';
          return undefined;
        }),
      } as any,
      mockNotificationsService as any,
      mockSmsService as any,
      mockEmailService as any,
    );

    mockPrismaService.events.findFirst.mockResolvedValueOnce({
      id: eventId,
      title: 'Paid Tech Summit',
      starts_at: new Date('2026-12-30T14:00:00.000Z'),
      currency: 'ETB',
      community: {
        id: communityId,
        name: 'Tech',
        slug: 'tech',
        creator_id: adminId,
        is_private: false,
      },
    });
    mockPrismaService.users.findFirst.mockResolvedValueOnce({
      id: userId,
      username: 'close_friend',
      first_name: 'Abebe',
      phone_number: '+251922334455',
    });
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.findFirst.mockResolvedValueOnce(null);
    mockPrismaService.$transaction.mockImplementationOnce(async (cb: any) =>
      cb({
        event_payments: {
          create: jest.fn().mockImplementationOnce(async ({ data }: any) => data),
        },
        event_participants: {
          upsert: jest.fn().mockResolvedValueOnce({}),
        },
      }),
    );

    const res = await compService.grantEventPass(eventId, adminId, { identifier: '@close_friend' });
    expect(res.alreadyPaid).toBe(false);
    expect(res.payment.provider).toBe('owner_comp');
    expect(res.payment.amount).toBe(0);
    expect(res.payment.qrToken?.startsWith('NEXUS1.')).toBe(true);
    expect(mockSmsService.sendSms).toHaveBeenCalledWith({
      to: '+251922334455',
      message: expect.stringContaining('Nexus Pass for Abebe - Event: Paid Tech Summit'),
    });
  });

  it('verifies a direct real-money Telebirr receipt against Ethio Telecom portal and prevents replay', async () => {
    const directService = new PaymentsService(
      mockPrismaService,
      {
        get: jest.fn((key: string) => {
          if (key === 'encryption.secret') return 'test-secret-key';
          if (key === 'chapa.secretKey') return 'CHAPA_TEST_SEC_123456';
          return undefined;
        }),
      } as any,
      mockNotificationsService as any,
      mockSmsService as any,
      mockEmailService as any,
    );

    mockPrismaService.events.findFirst.mockResolvedValueOnce({
      id: eventId,
      creator_id: adminId,
      title: 'Real ETB Campus Event',
      starts_at: new Date('2026-12-30T14:00:00.000Z'),
      approval_status: 'approved',
      price: 10,
      currency: 'ETB',
      max_participants: null,
      community: {
        id: communityId,
        name: 'Campus Club',
        slug: 'campus',
        creator_id: adminId,
        is_private: false,
        payout_bank_slug: 'telebirr',
        payout_account_number: '0911225678',
        payout_account_name: 'Samir Nafie',
        owner: { id: adminId, phone_number: '+251911225678' },
      },
    });
    mockPrismaService.users.findFirst.mockResolvedValueOnce({
      id: userId,
      username: 'student2',
      first_name: 'Hanna',
      email: 'hanna@example.com',
      phone_number: '+251922334455',
    });
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.findFirst
      .mockResolvedValueOnce(null) // existingPaid
      .mockResolvedValueOnce(null); // duplicateReceipt

    const fetchSpy = jest.spyOn(global, 'fetch' as any).mockResolvedValueOnce({
      ok: true,
      text: async () => `
        <html><body><table>
          <tr><td>የገንዘብ ተቀባይ ስም/Credited Party name</td><td>Samir Nafie</td></tr>
          <tr><td>የገንዘብ ተቀባይ ቴሌብር ቁ./Credited party account no</td><td>2519****5678</td></tr>
          <tr><td>የክፍያው ሁኔታ/transaction status</td><td>Completed</td></tr>
          <tr><td>የክፍያ ቁጥር/Receipt No.</td><td>CKE89TEST1</td></tr>
          <tr><td>የተከፈለው መጠን/Settled Amount</td><td>10.00 Birr</td></tr>
        </table></body></html>
      `,
    } as any);

    mockPrismaService.$transaction.mockImplementationOnce(async (cb: any) =>
      cb({
        event_payments: {
          findFirst: jest.fn().mockResolvedValueOnce(null),
          create: jest.fn().mockImplementationOnce(async ({ data }: any) => data),
        },
        event_participants: {
          upsert: jest.fn().mockResolvedValueOnce({}),
        },
      }),
    );

    const result = await directService.verifyTelebirrDirectTransfer(eventId, userId, {
      receiptInput: 'Paid 10 ETB: https://transactioninfo.ethiotelecom.et/receipt/CKE89TEST1',
    });

    expect(result.verified).toBe(true);
    expect(result.payment.provider).toBe('telebirr_direct');
    expect(result.payment.txRef).toBe('telebirr:CKE89TEST1');
    expect(result.qrToken?.startsWith('NEXUS1.')).toBe(true);
    expect(mockSmsService.sendSms).toHaveBeenCalledWith({
      to: '+251922334455',
      message: expect.stringContaining('Nexus Pass for Hanna - Event: Real ETB Campus Event'),
    });
    expect(mockSmsService.sendSms.mock.calls[0][0].message).toContain('CKE89TEST1');
    expect(mockSmsService.sendSms.mock.calls[0][0].message.length).toBeLessThanOrEqual(155);
    expect(mockEmailService.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'hanna@example.com',
        subject: 'Nexus Ticket Receipt — Real ETB Campus Event (10 ETB)',
        text: expect.stringContaining('CKE89TEST1'),
        attachments: [
          expect.objectContaining({
            filename: 'nexus-qr-real-etb-campus-event.png',
            contentType: 'image/png',
            content: expect.any(Buffer),
          }),
        ],
      }),
    );
    const telebirrEmailCall = mockEmailService.sendMail.mock.calls[0][0];
    expect(telebirrEmailCall.attachments[0].content.subarray(0, 4).toString('hex')).toBe('89504e47');

    fetchSpy.mockRestore();
  }, 15000);

  it('verifies horizontal 3-column Ethio Telecom receipts distinctly per receipt ID without colliding on headers', async () => {
    const directService = new PaymentsService(
      mockPrismaService,
      {
        get: jest.fn((key: string) => {
          if (key === 'encryption.secret') return 'test-secret-key';
          return undefined;
        }),
      } as any,
      mockNotificationsService as any,
      mockSmsService as any,
      mockEmailService as any,
    );

    mockPrismaService.events.findFirst.mockResolvedValueOnce({
      id: eventId,
      creator_id: adminId,
      title: "joe's",
      starts_at: new Date('2026-12-30T14:00:00.000Z'),
      approval_status: 'approved',
      price: 1,
      currency: 'ETB',
      max_participants: null,
      community: {
        id: communityId,
        name: 'john',
        slug: 'john',
        creator_id: adminId,
        is_private: false,
        payout_bank_slug: null,
        payout_account_number: null,
        owner: { id: adminId, first_name: 'jodo', phone_number: '+251966708008' },
      },
    });
    mockPrismaService.users.findFirst.mockResolvedValueOnce({
      id: userId,
      username: 'SageofSixGoons',
      first_name: 'Samir',
      phone_number: '+251901110062',
    });
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const fetchSpy = jest.spyOn(global, 'fetch' as any).mockResolvedValueOnce({
      ok: true,
      text: async () => `
        <html><body><table>
          <tr><td>የገንዘብ ተቀባይ ስም/Credited Party name</td><td>jodo</td></tr>
          <tr><td>የገንዘብ ተቀባይ ቴሌብር ቁ./Credited party account no</td><td>2519****8008</td></tr>
          <tr><td>የክፍያው ሁኔታ/transaction status</td><td>Completed</td></tr>
          <tr>
            <td>የክፍያ ቁጥር/Receipt No.</td>
            <td>የክፍያ ቀን/Payment date</td>
            <td>የተከፈለው መጠን/Settled Amount</td>
          </tr>
          <tr>
            <td>DL92REAL77</td>
            <td>28-12-2026 14:35:00</td>
            <td>1.00 Birr</td>
          </tr>
        </table></body></html>
      `,
    } as any);

    mockPrismaService.$transaction.mockImplementationOnce(async (cb: any) =>
      cb({
        event_payments: {
          findFirst: jest.fn().mockResolvedValueOnce(null),
          create: jest.fn().mockImplementationOnce(async ({ data }: any) => data),
        },
        event_participants: {
          upsert: jest.fn().mockResolvedValueOnce({}),
        },
      }),
    );

    const result = await directService.verifyTelebirrDirectTransfer(eventId, userId, {
      receiptInput: 'https://transactioninfo.ethiotelecom.et/receipt/DL92REAL77',
    });

    expect(result.verified).toBe(true);
    expect(result.payment.txRef).toBe('telebirr:DL92REAL77');
    expect(result.payment.providerRef).toBe('DL92REAL77');
    fetchSpy.mockRestore();
  });

  it('returns both paid tickets and free joined events sorted by startsAt and checks in free QR passes', async () => {
    const freeEventId = '88888888-8888-8888-8888-888888888888';
    const paidSoonEventId = '99999999-9999-9999-9999-999999999999';
    const passedEventId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    const soonDate = new Date(Date.now() + 2 * 24 * 3600 * 1000);
    const laterDate = new Date(Date.now() + 5 * 24 * 3600 * 1000);
    const pastDate = new Date(Date.now() - 4 * 24 * 3600 * 1000);

    mockPrismaService.event_payments.findMany.mockResolvedValueOnce([
      {
        id: 'pay-past',
        event_id: passedEventId,
        user_id: userId,
        tx_ref: 'nx-past',
        provider: 'chapa',
        amount: 50,
        currency: 'ETB',
        status: 'paid',
        qr_token: 'NEXUS1.past.sig',
        paid_at: pastDate,
        event: {
          id: passedEventId,
          title: 'Passed Meetup',
          starts_at: pastDate,
          ends_at: null,
          price: 50,
          currency: 'ETB',
          community: { id: communityId, name: 'Tech', slug: 'tech', category: { id: 'c1', name: 'tech' } },
          participants: [{ user_id: userId }],
          _count: { participants: 12 },
        },
      },
      {
        id: 'pay-soon',
        event_id: paidSoonEventId,
        user_id: userId,
        tx_ref: 'nx-soon',
        provider: 'telebirr_direct',
        amount: 20,
        currency: 'ETB',
        status: 'paid',
        qr_token: 'NEXUS1.soon.sig',
        paid_at: new Date(),
        event: {
          id: paidSoonEventId,
          title: 'Paid Soon Summit',
          starts_at: soonDate,
          ends_at: null,
          price: 20,
          currency: 'ETB',
          community: { id: communityId, name: 'Tech', slug: 'tech', category: { id: 'c1', name: 'tech' } },
          participants: [{ user_id: userId }],
          _count: { participants: 8 },
        },
      },
    ]);

    mockPrismaService.event_participants.findMany.mockResolvedValueOnce([
      {
        event_id: freeEventId,
        user_id: userId,
        joined_at: new Date(),
        event: {
          id: freeEventId,
          title: 'Free Study Jam',
          starts_at: laterDate,
          ends_at: null,
          price: null,
          currency: null,
          community: { id: communityId, name: 'Tech', slug: 'tech', creator_id: adminId, category: { id: 'c1', name: 'tech' } },
          _count: { participants: 4 },
        },
      },
    ]);

    const tickets = await service.getMyTickets(userId);
    expect(tickets.map((t) => t.eventId)).toEqual([
      paidSoonEventId,
      freeEventId,
      passedEventId,
    ]);

    const freeTicket = tickets[1];
    expect(freeTicket.provider).toBe('free_rsvp');
    expect(freeTicket.qrToken?.startsWith('NEXUS1.')).toBe(true);

    // Now scan that free QR token at the gate
    mockPrismaService.events.findFirst.mockResolvedValueOnce({
      id: freeEventId,
      title: 'Free Study Jam',
      price: null,
      community: { id: communityId, name: 'Tech', slug: 'tech', creator_id: adminId },
    });
    mockPrismaService.event_payments.findFirst.mockResolvedValueOnce(null);
    mockPrismaService.event_participants.findUnique
      .mockResolvedValueOnce({
        event_id: freeEventId,
        user_id: userId,
        joined_at: new Date(),
        user: { id: userId, username: 'alice' },
      })
      .mockResolvedValueOnce({
        event_id: freeEventId,
        user_id: userId,
      });
    mockPrismaService.event_payments.create.mockImplementationOnce(async ({ data }: any) => ({
      ...data,
      user: { id: userId, username: 'alice' },
    }));
    mockPrismaService.event_bans.findUnique.mockResolvedValueOnce(null);
    mockPrismaService.event_payments.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrismaService.event_payments.findUnique.mockResolvedValueOnce({
      id: 'free-pay-1',
      event_id: freeEventId,
      user_id: userId,
      tx_ref: freeTicket.txRef,
      provider: 'free_rsvp',
      amount: 0,
      currency: 'ETB',
      status: 'paid',
      checked_in_at: new Date(),
    });

    const checkInRes = await service.checkInEventTicket(freeEventId, adminId, freeTicket.qrToken!);
    expect(checkInRes.status).toBe('checked_in');
    expect(checkInRes.payment.provider).toBe('free_rsvp');
  });
});
