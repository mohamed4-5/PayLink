import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AccountsController } from './accounts.controller.js';
import { AccountsService } from './accounts.service.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { RolesGuard } from './roles.guard.js';
import { WalletsModule } from '../wallets/wallets.module.js';
import { WalletsController } from '../wallets/wallets.controller.js';
import { TopUpsModule } from '../topups/topups.module.js';
import { TopUpsController } from '../topups/topups.controller.js';

@Module({
  imports: [
    WalletsModule,
    TopUpsModule,
    JwtModule.registerAsync({
      useFactory: () => {
        const secret = process.env.JWT_SECRET;

        if (!secret || secret.length < 32) {
          throw new Error(
            'JWT_SECRET must be set and at least 32 characters.',
          );
        }

        return {
          secret,
          signOptions: { expiresIn: '1h' },
        };
      },
    }),
  ],
  controllers: [AccountsController, TopUpsController, WalletsController],
  providers: [AccountsService, JwtAuthGuard, RolesGuard],
  exports: [AccountsService, JwtModule, JwtAuthGuard, RolesGuard],
})
export class AccountsModule {}