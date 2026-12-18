import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { AccountsService } from './accounts.service.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import type { LoginDto, RegisterDto, AuthUser } from './accounts.types.js';

interface AuthenticatedRequest extends Request {
  user: AuthUser;
}

@Controller('auth')
export class AccountsController {
  constructor(private readonly accountsService: AccountsService) {}

  @Post('register')
  register(@Body() body: RegisterDto) {
    return this.accountsService.register(body);
  }

  @Post('login')
  login(@Body() body: LoginDto) {
    return this.accountsService.login(body);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  getProfile(@Req() request: AuthenticatedRequest) {
    return this.accountsService.getProfile(request.user.sub);
  }
}