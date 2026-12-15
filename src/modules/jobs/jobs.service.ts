import { UsageService } from '../usage/usage.service';
import { BillionConnectService, JoyTel } from '@http';
import { WinstonLoggerService } from '@logger';
import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '@prisma';
import { OrderStatus, TransactionStatus } from '@prisma/client';
import { OrderService } from '../order/order.service';
import { PromoCodeService } from '../promocode';

/** Через сколько брошенный заказ в статусе CREATED считается протухшим */
const STALE_ORDER_TTL_MS = 24 * 60 * 60 * 1000;

/** Статусы, при которых деньги уже в системе — такие заказы отменять нельзя */
const PAID_TRANSACTION_STATUSES = [TransactionStatus.SUCCESS, TransactionStatus.WAITING_ORDER_CONFIRMATION];

/** partner.identified_number поставщика Joytel. */
const JOYTEL_IDENTIFIED_NUMBER = 1;

/** Как часто обновлять расход одной eSIM из фоновой задачи (по запросу пользователя он обновляется сразу). */
const USAGE_REFRESH_MIN_INTERVAL_MS = 3 * 60 * 60 * 1000;

@Injectable()
export class JobsService {
  constructor(
    private readonly logger: WinstonLoggerService,
    private readonly prisma: PrismaService,
    private readonly joyTelService: JoyTel,
    private readonly billionConnectService: BillionConnectService,
    private readonly orderService: OrderService,
    private readonly promoCodeService: PromoCodeService,
    private readonly usageService: UsageService,
  ) {}

  private isProcessingConfirmedPayments = false;
  private isCancellingStaleOrders = false;

  @Cron(CronExpression.EVERY_12_HOURS)
  async updateBalance() {
    this.logger.log('Joy Tel Orders Checker CRON is working!');
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async processPendingConfirmedPayments() {
    if (this.isProcessingConfirmedPayments) {
      return;
    }

    this.isProcessingConfirmedPayments = true;

    try {
      const transactions = await this.prisma.transaction.findMany({
        where: {
          status: TransactionStatus.SUCCESS,
          user_id: { not: null },
          order: {
            sims: {
              some: {
                status: OrderStatus.CREATED,
              },
            },
          },
        },
        select: {
          id: true,
          user_id: true,
        },
        orderBy: {
          created_at: 'asc',
        },
        take: 20,
      });

      for (const transaction of transactions) {
        try {
          await this.orderService.create(transaction.user_id, transaction.id);
        } catch (error) {
          this.logger.error(`Confirmed payment recovery failed for transaction ${transaction.id}`, error);
        }
      }
    } finally {
      this.isProcessingConfirmedPayments = false;
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async cancelStaleOrders() {
    if (this.isCancellingStaleOrders) {
      return;
    }

    this.isCancellingStaleOrders = true;

    try {
      const cutoff = new Date(Date.now() - STALE_ORDER_TTL_MS);

      const staleOrders = await this.prisma.order.findMany({
        where: {
          status: OrderStatus.CREATED,
          created_at: { lt: cutoff },
          // «Оболочки» B2B-заказов (у них нет транзакций оплаты по определению) — не брошенные корзины:
          // деньги по ним ведёт ResellerLedger, а статусом управляет B2bSettlementService
          reseller_order_id: null,
          // Заказы с пришедшими деньгами не трогаем ни при каких условиях
          transactions: { none: { status: { in: PAID_TRANSACTION_STATUSES } } },
        },
        select: {
          id: true,
          transactions: { select: { id: true } },
        },
        orderBy: { created_at: 'asc' },
        take: 20,
      });

      for (const order of staleOrders) {
        try {
          const cancelled = await this.cancelStaleOrder(order.id);

          if (!cancelled) {
            continue;
          }

          for (const transaction of order.transactions) {
            await this.promoCodeService.cancelUsageByTransaction(transaction.id);
          }

          this.logger.log(`Stale order ${order.id} cancelled after ${STALE_ORDER_TTL_MS / 3600000}h`);
        } catch (error) {
          this.logger.error(`Stale order cancellation failed for order ${order.id}`, error);
        }
      }
    } finally {
      this.isCancellingStaleOrders = false;
    }
  }

  private async cancelStaleOrder(orderId: number): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // Оплата могла прийти между выборкой и этим обновлением — перепроверяем под транзакцией
      const paid = await tx.transaction.count({
        where: {
          order_id: orderId,
          status: { in: PAID_TRANSACTION_STATUSES },
        },
      });

      if (paid > 0) {
        return false;
      }

      const updated = await tx.order.updateMany({
        where: { id: orderId, status: OrderStatus.CREATED },
        data: { status: OrderStatus.FAILED },
      });

      if (updated.count === 0) {
        return false;
      }

      await tx.sims.updateMany({
        where: { order_id: orderId, status: OrderStatus.CREATED },
        data: { status: OrderStatus.FAILED },
      });

      await tx.transaction.updateMany({
        where: { order_id: orderId, status: TransactionStatus.PENDING },
        data: { status: TransactionStatus.CANCELED },
      });

      return true;
    });
  }

  private isUpdatingUsage = false;

  @Cron('*/20 * * * *')
  async updateUsage() {
    if (this.isUpdatingUsage) return;
    this.isUpdatingUsage = true;
    try {
      // Joytel не разрешает опрашивать расход без запроса клиента (суточный лимит, код 702): его eSIM здесь не трогаем,
      // расход Joytel обновляется только по обращению пользователя или партнёра (UsageService.forSim).
      // Остальных провайдеров опрашиваем без истёкших eSIM и тех, что проверяли недавно, начиная с давно не проверявшихся;
      // при упоре в лимит останавливаем весь проход
      const recently = new Date(Date.now() - USAGE_REFRESH_MIN_INTERVAL_MS);
      const sims = await this.prisma.sims.findMany({
        where: {
          status: 'COMPLETED',
          partner: { identified_number: { not: JOYTEL_IDENTIFIED_NUMBER } },
          AND: [
            { OR: [{ sim_status: null }, { sim_status: { not: 'EXPIRED' } }] },
            { OR: [{ usage_checked_at: null }, { usage_checked_at: { lt: recently } }] },
          ],
        },
        orderBy: { usage_checked_at: { sort: 'asc', nulls: 'first' } },
        select: { id: true },
      });
      for (const sim of sims) {
        try {
          await this.usageService.forSim(sim.id);
        } catch (error: any) {
          this.logger.warn(`Balance refresh failed for SIM ${sim.id}`);
          if (error?.getResponse?.()?.rate_limited) {
            this.logger.warn('Provider usage limit reached, balance refresh stopped until next run');
            break;
          }
        }
      }
    } finally {
      this.isUpdatingUsage = false;
    }
  }

  // @Cron(CronExpression.EVERY_10_SECONDS)
  // async checkSimStatusOnPartnerSide() {
  //   this.logger.log('Sim Status on partner side CRON is working!');
  //   const sims = await this.prisma.sims.findMany({
  //     where: {
  //       status: OrderStatus.COMPLETED,
  //       sim_status: null,
  //     },
  //     select: {
  //       id: true,
  //       coupon: true,
  //       partner_id: true,
  //       channel_order_id: true,
  //       iccid: true,
  //     },
  //   });
  //   console.log(sims);

  //   if (!sims || sims.length === 0) {
  //     this.logger.log('Sims not found for update status');
  //     return;
  //   }

  //   for (let sim of sims) {
  //     if (sim.partner_id === PartnerIds.JOYTEL) {
  //       const response = await this.joyTelService.getStatus({ coupon: sim?.coupon });
  //       console.log('Joytel check status response: ', response);
  //     }
  //     if (sim.partner_id === PartnerIds.BILLION_CONNECT) {
  //       const response = await this.billionConnectService.getStatus({ iccid: sim?.iccid });
  //       console.log('BC CHECK status cron response: ', response);
  //     }
  //   }
  //   this.logger.info('Finish update partner status in partner side');
  // }

  // @Cron(CronExpression.EVERY_12_HOURS)
  // async updateBalance() {
  //   this.logger.log('Joy Tel Orders Checker CRON is working!');
  // }
}
