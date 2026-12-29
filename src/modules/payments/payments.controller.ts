import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Req,
  Res,
  Headers,
  HttpCode,
  Query,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { PaymentsService } from './payments.service';
import { CurrentUser } from '@/core/decorators/current-user.decorator';
import { Public } from '@/core/decorators/public.decorator';
import { ZodValidationPipe } from '@/core/pipes/zod-validation.pipe';
import { uuidSchema } from '@/core/utils/zod-utils';
import {
  initializeEventPaymentSchema,
  InitializeEventPaymentDto,
  checkInSchema,
  CheckInDto,
  updateCommunityPayoutSchema,
  UpdateCommunityPayoutDto,
  grantEventPassSchema,
  GrantEventPassDto,
  verifyTelebirrReceiptSchema,
  VerifyTelebirrReceiptDto,
} from './dto';

@Controller()
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Get('payments/banks')
  async getPayoutBanks(@Query('currency') currency?: string) {
    return this.paymentsService.getPayoutBanks(currency || 'ETB');
  }

  @Post('payments/events/:eventId/initialize')
  async initializeEventPayment(
    @Param('eventId', new ZodValidationPipe(uuidSchema)) eventId: string,
    @CurrentUser() user: any,
    @Req() req: Request,
    @Body(new ZodValidationPipe(initializeEventPaymentSchema)) dto: InitializeEventPaymentDto,
  ) {
    const protocol = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
    const host = req.get('host');
    const origin = host ? `${protocol}://${host}` : undefined;
    return this.paymentsService.initializeEventPayment(
      eventId,
      user.id,
      origin,
      dto?.returnUrl,
      dto?.paymentMethod,
    );
  }

  @Get('payments/chapa/verify/:txRef')
  async verifyChapaPayment(
    @Param('txRef') txRef: string,
    @CurrentUser() user: any,
  ) {
    return this.paymentsService.verifyChapaPayment(txRef, user.id);
  }

  @Get('payments/events/:eventId/direct-transfer-info')
  async getDirectTransferInfo(
    @Param('eventId', new ZodValidationPipe(uuidSchema)) eventId: string,
    @CurrentUser() user: any,
  ) {
    return this.paymentsService.getDirectTransferInfo(eventId, user.id);
  }

  @Post('payments/events/:eventId/verify-telebirr')
  @HttpCode(200)
  async verifyTelebirrDirectTransfer(
    @Param('eventId', new ZodValidationPipe(uuidSchema)) eventId: string,
    @CurrentUser() user: any,
    @Body(new ZodValidationPipe(verifyTelebirrReceiptSchema)) dto: VerifyTelebirrReceiptDto,
  ) {
    return this.paymentsService.verifyTelebirrDirectTransfer(eventId, user.id, dto);
  }

  @Public()
  @Post('payments/chapa/webhook')
  @HttpCode(200)
  async handleWebhook(
    @Req() req: Request & { rawBody?: Buffer },
    @Body() body: any,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    return this.paymentsService.handleChapaWebhook(req.rawBody, body, headers);
  }

  @Public()
  @Get('payments/chapa/return')
  async handleChapaReturn(
    @Query('tx_ref') txRef: string | undefined,
    @Res() res: Response,
  ) {
    const escapedTx = (txRef || '').replace(/[<>"'&]/g, '');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>Nexus Payment Complete</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; background:#151312; color:#fcf9f8; text-align:center; padding:24px; }
      .card { max-width:380px; background:#211e1c; border:1px solid rgba(232,167,54,0.35); border-radius:20px; padding:28px 24px; }
      h1 { margin:0 0 10px; font-size:20px; color:#e8a736; }
      p { margin:0; font-size:14px; color:#cfc7c0; line-height:1.5; }
      code { display:inline-block; margin-top:12px; padding:4px 8px; background:#2c2825; border-radius:8px; font-size:12px; color:#f6c368; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>Payment Submitted</h1>
      <p>Verifying your Chapa transaction and generating your event QR pass...</p>
      ${escapedTx ? `<code>${escapedTx}</code>` : ''}
    </div>
  </body>
</html>`);
  }

  @Get('payments/my-tickets')
  async getMyTickets(@CurrentUser() user: any) {
    return this.paymentsService.getMyTickets(user.id);
  }

  @Get('admin/communities/:slug/payout-settings')
  async getCommunityPayoutSettings(
    @Param('slug') slug: string,
    @CurrentUser() user: any,
  ) {
    return this.paymentsService.getCommunityPayoutSettings(slug, user.id);
  }

  @Patch('admin/communities/:slug/payout-settings')
  async updateCommunityPayoutSettings(
    @Param('slug') slug: string,
    @CurrentUser() user: any,
    @Body(new ZodValidationPipe(updateCommunityPayoutSchema)) dto: UpdateCommunityPayoutDto,
  ) {
    return this.paymentsService.updateCommunityPayoutSettings(slug, user.id, dto);
  }

  @Get('admin/events/:eventId/payments')
  async getEventPaymentsAdmin(
    @Param('eventId', new ZodValidationPipe(uuidSchema)) eventId: string,
    @CurrentUser() user: any,
  ) {
    return this.paymentsService.getEventPaymentsAdmin(eventId, user.id);
  }

  @Post('admin/events/:eventId/check-in')
  @HttpCode(200)
  async checkInEventTicket(
    @Param('eventId', new ZodValidationPipe(uuidSchema)) eventId: string,
    @CurrentUser() user: any,
    @Body(new ZodValidationPipe(checkInSchema)) dto: CheckInDto,
  ) {
    return this.paymentsService.checkInEventTicket(eventId, user.id, dto.qrData);
  }

  @Post('admin/events/:eventId/grant-pass')
  @HttpCode(200)
  async grantEventPass(
    @Param('eventId', new ZodValidationPipe(uuidSchema)) eventId: string,
    @CurrentUser() user: any,
    @Body(new ZodValidationPipe(grantEventPassSchema)) dto: GrantEventPassDto,
  ) {
    return this.paymentsService.grantEventPass(eventId, user.id, dto);
  }
}
