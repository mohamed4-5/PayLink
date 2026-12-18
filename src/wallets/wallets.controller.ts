import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../accounts/jwt-auth.guard.js';
import type { AuthUser } from '../accounts/accounts.types.js';
import { WalletsService } from './wallets.service.js';

interface AuthenticatedRequest extends Request {
  user: AuthUser;
}

@Controller('wallets')
@UseGuards(JwtAuthGuard)
export class WalletsController {
  constructor(private readonly walletsService: WalletsService) {}

  @Get('me')
  getMyWallet(@Req() request: AuthenticatedRequest) {
    return this.walletsService.getUserWallet(request.user.sub);
  }

  /** FR-3: ledger history of my wallet, newest first, paginated. */
  @Get('me/transactions')
  getMyTransactions(
    @Req() request: AuthenticatedRequest,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.walletsService.getTransactions(
      request.user.sub,
      Number(limit ?? 20),
      Number(offset ?? 0),
    );
  }
}
