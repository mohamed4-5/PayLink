import {
  Controller,
  Get,
  Req,
  UseGuards,
} from '@nestjs/common';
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
}