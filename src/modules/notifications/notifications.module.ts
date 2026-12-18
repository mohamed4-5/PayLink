import { Controller, Get, Module, Post, Query } from '@nestjs/common';
import { NotificationService } from './notification.service.js';

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationService) {}

  @Get()
  list(@Query('paymentId') paymentId?: string) {
    return paymentId
      ? this.notifications.getByPaymentId(paymentId)
      : this.notifications.getAll();
  }

  @Post('retry')
  retry() {
    return this.notifications.retryPending();
  }
}

@Module({
  controllers: [NotificationsController],
  providers: [NotificationService],
  exports: [NotificationService],
})
export class NotificationsModule {}
