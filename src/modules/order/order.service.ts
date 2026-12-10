import { MobilineActivationService } from './mobiline-activation.service';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { UpdateOrderDto, GetOrderDto, AddToBasket } from './dto';
import { PrismaService } from '@prisma';
import { OrderStatus, Prisma, Status, TransactionStatus } from '@prisma/client';
import { BillionConnectService, JoyTel } from '@http';
import { PartnerIds } from '@enums';
import {
  paginate,
  QrService,
  sendMailHelper,
  sendEsimReadyMail,
  generateFastEsimInstallmentString,
  newOrderMessage,
  saveQrCode,
  getRemainingDays,
} from '@helpers';
import { v4 as uuidv4 } from 'uuid';
import { BillionConnectCallbackResponse, JoyTelCallbackResponse, NotifyResponseJoyTel } from '@interfaces';
import { GatewayGateway } from '../gateway';
import { WinstonLoggerService } from '@logger';
import { basket_empty, user_not_found, order_not_found, FilePath, partner_not_found } from '@constants';
import { MAIL_USER } from '@config';
import { TelegramBotService } from 'src/common/helpers/telegram-bot.service';
import { CreateSimService } from './create-sim/create-sim.service';
import { OrderEventsService } from 'src/modules/order-events/order-events.service';

@Injectable()
export class OrderService {
  constructor(
    private readonly prisma: PrismaService,
    private joyTel: JoyTel,
    private readonly billionConnect: BillionConnectService,
    private readonly socketGateway: GatewayGateway,
    private readonly qrService: QrService,
    private readonly logger: WinstonLoggerService,
    private readonly telegramBotService: TelegramBotService,
    private readonly createSimsService: CreateSimService,
    private readonly orderEvents: OrderEventsService,
    private readonly mobiline: MobilineActivationService,
  ) {}
  /**
   * Полная история выдачи заказа: что отправили партнёру, что он ответил,
   * на каком шаге всё остановилось. Нужна, чтобы отвечать на «почему eSIM
   * не вышла» без похода в логи контейнера — раньше этого не было видно
   * нигде, кроме Sims.response (и то только последний снимок, без истории).
   */
  async getOrderHistory(orderId: number) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, status: true, created_at: true, updated_at: true },
    });

    if (!order) {
      throw new NotFoundException(order_not_found['ru']);
    }

    const [sims, transactions, events] = await Promise.all([
      this.prisma.sims.findMany({
        where: { order_id: orderId },
        select: {
          id: true,
          partner_id: true,
          status: true,
          sim_status: true,
          iccid: true,
          order_tid: true,
          order_code: true,
          response: true,
          created_at: true,
          updated_at: true,
        },
        orderBy: { id: 'asc' },
      }),
      this.prisma.transaction.findMany({
        where: { order_id: orderId },
        select: { id: true, status: true, amount: true, created_at: true, updated_at: true },
        orderBy: { id: 'asc' },
      }),
      // Ось таймлайна — order_id: сюда попадают и события уровня заказа
      // (создан, оплата запрошена, вебхук пришёл), у которых sim_id нет, и
      // партнёрские шаги по конкретным eSIM.
      this.prisma.orderEvent.findMany({
        where: { order_id: orderId },
        orderBy: { created_at: 'asc' },
        select: {
          id: true,
          sim_id: true,
          partner_id: true,
          event: true,
          severity: true,
          message: true,
          meta: true,
          created_at: true,
        },
      }),
    ]);

    return {
      success: true,
      data: {
        order,
        transactions,
        // Единый хронологический таймлайн — то, что в первую очередь
        // показывает CRM. sim_id проставлен только у событий конкретной eSIM.
        timeline: events,
        // Текущий снимок по каждой eSIM — нужен как запасной вариант для
        // заказов, оформленных до появления этой истории: тогда events будет
        // пуст, но хотя бы видно последний сохранённый ответ партнёра.
        sims,
      },
    };
  }

  async findAll(query: GetOrderDto) {
    const select = this.getAdminOrderSelect();
    const where = this.buildAdminOrderWhere(query);

    const { data, ...meta } = await paginate('order', {
      page: query?.page,
      size: query?.size,
      filter: query?.filters,
      sort: query?.sort,
      select,
      where,
    });

    return {
      success: true,
      message: 'success',
      data: data?.map((order: any) => this.mapAdminOrder(order)),
      ...meta,
    };
  }

  private getAdminOrderSelect(): Prisma.OrderSelect {
    return {
      id: true,
      status: true,
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phone_number: true,
        },
      },
      transactions: {
        select: {
          id: true,
          amount: true,
          status: true,
          created_at: true,
        },
        orderBy: {
          created_at: 'desc',
        },
      },
      sims: {
        select: {
          id: true,
          iccid: true,
          pin_1: true,
          puk_1: true,
          // Серийная пара JoyTel: по ней поддержка ищет eSIM в кабинете партнёра.
          // pin_1 — это обычный PIN симки (0000), для проверки у партнёра не годится.
          sn_pin: true,
          sn_code: true,
          sn_puk: true,
          qrcode: true,
          status: true,
          sim_status: true,
          usage_snapshot: true,
          tariff: {
            select: {
              id: true,
              name_en: true,
              name_ru: true,
              quantity_sms: true,
              quantity_minute: true,
              quantity_internet: true,
              validity_period: true,
              price_sell: true,
            },
          },
          created_at: true,
        },
      },
      created_at: true,
    };
  }

  private buildAdminOrderWhere(query: GetOrderDto): Prisma.OrderWhereInput {
    // «Оболочки» B2B-заказов в розничный список не попадают
    const where: Prisma.OrderWhereInput = { reseller_order_id: null };

    if (query?.id) {
      where.id = query.id;
    }

    if (query?.status) {
      where.status = query.status;
    } else {
      // Прячем брошенные корзины, которые крон отменил по таймауту: FAILED и денег не было.
      // Настоящие сбои выдачи (оплата прошла, провижининг упал) остаются в списке.
      where.NOT = {
        status: OrderStatus.FAILED,
        transactions: { none: { status: TransactionStatus.SUCCESS } },
      };
    }

    const createdAt = this.buildCreatedAtFilter(query);
    if (createdAt) {
      where.created_at = createdAt;
    }

    const email = query?.email?.trim();
    if (email) {
      where.user = { email: { contains: email, mode: 'insensitive' } };
    }

    const iccid = query?.iccid?.trim();
    if (iccid) {
      where.sims = { some: { iccid: { contains: iccid, mode: 'insensitive' } } };
    }

    const search = query?.search?.trim();
    if (search) {
      const or: Prisma.OrderWhereInput[] = [
        { user: { name: { contains: search, mode: 'insensitive' } } },
        { user: { email: { contains: search, mode: 'insensitive' } } },
        { user: { phone_number: { contains: search, mode: 'insensitive' } } },
        { sims: { some: { iccid: { contains: search, mode: 'insensitive' } } } },
      ];

      // id числовой — ищем по нему только когда запрос действительно число,
      // иначе Prisma упадёт на несоответствии типа
      const asNumber = Number(search);
      if (Number.isInteger(asNumber) && asNumber > 0) {
        or.push({ id: asNumber });
      }

      where.OR = or;
    }

    return where;
  }

  private buildCreatedAtFilter(query: GetOrderDto): Prisma.DateTimeFilter | null {
    if (!query?.date_from && !query?.date_to) {
      return null;
    }

    const createdAt: Prisma.DateTimeFilter = {};

    if (query.date_from) {
      createdAt.gte = this.parseDateFilter(query.date_from, false);
    }

    if (query.date_to) {
      createdAt.lte = this.parseDateFilter(query.date_to, true);
    }

    if (createdAt.gte && createdAt.lte && createdAt.gte > createdAt.lte) {
      throw new BadRequestException('date_from must be less than or equal to date_to');
    }

    return createdAt;
  }

  private parseDateFilter(value: string, endOfDay: boolean): Date {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const time = endOfDay ? '23:59:59.999' : '00:00:00.000';
      return new Date(`${value}T${time}+05:00`);
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Invalid date filter');
    }

    return date;
  }

  private getOrderTotalAmount(order: any): number {
    const transaction =
      order?.transactions?.find((item: any) => item?.status === TransactionStatus.SUCCESS) || order?.transactions?.[0];
    const amount = Number(transaction?.amount || 0);

    return Number.isFinite(amount) ? amount / 100 : 0;
  }

  private mapAdminOrder(order: any) {
    const transaction =
      order?.transactions?.find((item: any) => item?.status === TransactionStatus.SUCCESS) || order?.transactions?.[0];

    return {
      id: order?.id,
      status: order?.status,
      sim_count: order?.sims?.length ?? 0,
      total_amount: this.getOrderTotalAmount(order),
      transaction: transaction
        ? {
            id: transaction?.id,
            status: transaction?.status,
            amount: this.getOrderTotalAmount({ transactions: [transaction] }),
            created_at: transaction?.created_at,
          }
        : null,
      created_at: order?.created_at,
      user: order?.user
        ? {
            id: order?.user?.id,
            name: order?.user?.name,
            email: order?.user?.email,
            phone_number: order?.user?.phone_number,
          }
        : null,
      sims: order?.sims?.map((sim: any) => {
        return {
          id: sim?.id,
          iccid: sim?.iccid,
          pin_1: sim?.pin_1,
          puk_1: sim?.puk_1,
          sn_pin: sim?.sn_pin,
          sn_code: sim?.sn_code,
          sn_puk: sim?.sn_puk,
          status: sim?.status,
          sim_status: sim?.sim_status,
          usage_snapshot: sim?.usage_snapshot,
          qr_code: sim?.qrcode ? `/sims/${sim.id}/customer-qr` : null,
          activation_code: sim?.qrcode ?? null,
          tariff: {
            id: sim?.tariff?.id,
            name_ru: sim?.tariff?.name_ru,
            name_en: sim?.tariff?.name_en,
            quantity_sms: sim?.tariff?.quantity_sms,
            quantity_minute: sim?.tariff?.quantity_minute,
            quantity_internet: sim?.tariff?.quantity_internet,
            validity_period: sim?.tariff?.validity_period,
            price_sell: sim?.tariff?.price_sell / 100,
          },
          created_at: sim?.created_at,
          day_left: getRemainingDays(sim?.created_at, sim?.tariff?.validity_period),
        };
      }),
    };
  }

  async staticOrders(query: GetOrderDto, userId: number, lang: string) {
    const sims = await paginate('sims', {
      page: query?.page,
      size: query?.size,
      filter: query?.filters,
      sort: query?.sort,
      where: {
        user_id: userId,
      },
      select: {
        id: true,
        order_id: true,
        created_at: true,
        main_region: {
          select: {
            id: true,
            name_ru: true,
            name_en: true,
            image: true,
            created_at: true,
          },
        },
        tariff: {
          select: {
            id: true,
            is_4g: true,
            is_5g: true,
            name_ru: true,
            name_en: true,
            quantity_internet: true,
            validity_period: true,
            regions: {
              select: {
                id: true,
                [`name_${lang}`]: true,
                image: true,
                status: true,
                created_at: true,
              },
            },
          },
        },
      },
    });

    return {
      success: true,
      message: 'success',
      ...sims,
      data: sims?.data?.map((sim: any) => {
        return {
          id: sim?.id,
          order_id: sim?.order_id,
          region: {
            id: sim?.main_region?.id,
            name: sim?.main_region?.[`name_${lang}`],
            image: sim?.main_region?.image ? `${FilePath.REGION_ICON}/${sim?.main_region?.image}` : null,
            created_at: sim?.main_region?.created_at,
          },
          tariff: {
            id: sim?.tariff?.id,
            name: sim?.tariff?.[`name_${lang}`],
            usage: 300,
            day_left: getRemainingDays(sim?.created_at, sim?.tariff?.validity_period),
            is_4g: sim?.tariff?.is_4g,
            is_5g: sim?.tariff?.is_5g,
            quantity_internet: sim?.tariff?.quantity_internet,
            validity_period: sim?.tariff?.validity_period,
            qrcode: `/sims/${sim.id}/customer-qr`,
            regions: sim?.tariff?.regions?.map((region: any) => ({
              id: region?.id,
              name: region?.[`name_${lang}`],
              image: `${FilePath.REGION_ICON}/${region?.image}`,
              status: region?.status,
              created_at: region?.created_at,
            })),
          },
          created_at: sim?.created_at,
        };
      }),
    };
  }

  async findOne(id: number, userId: number) {
    const order = await this.prisma.order.findFirst({
      where: {
        id: id, user_id: userId,
      },
      select: {
        id: true,
        created_at: true,
        sims: {
          select: {
            id: true,
            qrcode: true,
            created_at: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    return {
      success: true,
      message: 'ok',
      data: {
        id: order?.id,
        created_at: order?.created_at,
      },
    };
  }

  // async create(user_id: number, transactionId: number) {
  //   this.logger.log('Creating order for user:', user_id);

  //   const basket = await this.prisma.basket.findFirst({
  //     where: {
  //       user_id: user_id,
  //     },
  //     select: {
  //       id: true,
  //       user: {
  //         select: {
  //           id: true,
  //           is_verified: true,
  //           email: true,
  //         },
  //       },
  //       items: {
  //         select: {
  //           id: true,
  //           tariff_id: true,
  //           region_id: true,
  //           tariff: {
  //             select: {
  //               id: true,
  //               status: true,
  //               sku_id: true,
  //               partner_id: true,
  //             },
  //           },
  //         },
  //       },
  //     },
  //   });

  //   if (!basket || basket?.items?.length === 0) {
  //     throw new BadRequestException(basket_empty['ru']);
  //   }

  //   if (!basket.user.is_verified) {
  //     throw new BadRequestException(user_not_found['ru']);
  //   }

  //   const newOrder = await this.prisma.order.create({
  //     data: {
  //       user_id,
  //       status: OrderStatus.CREATED,
  //       transaction_id: transactionId,
  //     },
  //     select: {
  //       id: true,
  //       user: true,
  //     },
  //   });

  //   const orders = [];
  //   const responses = [];
  //   for (const item of basket.items) {
  //     try {
  //       if (item.tariff.status !== Status.ACTIVE) {
  //         throw new ConflictException(`Пакет ${item.tariff.id} неактивен!`);
  //       }

  //       let response: any;
  //       const partner_id = item.tariff.partner_id;

  //       if (partner_id === PartnerIds.JOYTEL) {
  //         const newSim = await this.prisma.sims.create({
  //           data: {
  //             user_id: basket.user.id,
  //             order_id: newOrder.id,
  //             status: OrderStatus.CREATED,
  //             partner_id: PartnerIds.JOYTEL,
  //             tariff_id: item.tariff_id,
  //             main_region_id: item?.region_id,
  //           },
  //         });
  //         response = await this.joyTel.submitEsimOrder(
  //           newSim.id,
  //           'Jetsim User',
  //           'string',
  //           MAIL_USER,
  //           item.tariff.sku_id,
  //           1,
  //         );
  //

  //         // response = {
  //         //   tradeCode: '1000',
  //         //   tradeMsg: '成功',
  //         //   tradeData: {
  //         //     channelOrderId: '137',
  //         //     orderId: '2756382091550128',
  //         //     subOrderList: [
  //         //       {
  //         //         subOrderId: '1756382091554129',
  //         //         channelSubOrderId: '93',
  //         //       },
  //         //     ],
  //         //   },
  //         // };
  //         let status = true;
  //         if (response.code !== 0 && response) {
  //           status = false;
  //         }

  //         await this.prisma.sims.update({
  //           where: {
  //             id: newSim.id,
  //           },
  //           data: {
  //             order_tid: response?.orderTid,
  //             order_code: response?.orderCode,
  //             status: status ? OrderStatus.REDEEM_COUPON : OrderStatus.FAILED,
  //             response: Object.assign(newSim?.response, response),
  //           },
  //           select: {
  //             id: true,
  //           },
  //         });
  //         if (status) {
  //           await this.telegramBotService.notifyOrderSuccess({
  //             partnerId: 1,
  //             orderId: newOrder.id,
  //             esimId: newSim.id,
  //             date: new Date().toISOString(),
  //             client: {
  //               name: newOrder.user.name,
  //               email: newOrder.user.email,
  //             },
  //             tradeCode: response.code,
  //             providerOrderId: response.orderTid,
  //             response,
  //           });
  //         } else {
  //           await this.telegramBotService.notifyOrderError({
  //             partnerId: 1,
  //             orderId: newOrder.id,
  //             esimId: newSim.id,
  //             date: new Date().toISOString(),
  //             client: {
  //               name: newOrder.user.name,
  //               email: newOrder.user.email,
  //             },
  //             errorCode: response.code,
  //             providerOrderId: response.orderTid,
  //             response,
  //           });
  //         }
  //       } else if (partner_id === PartnerIds.BILLION_CONNECT) {
  //         const newSim = await this.prisma.sims.create({
  //           data: {
  //             user_id: basket.user.id,
  //             order_id: newOrder.id,
  //             status: OrderStatus.CREATED,
  //             partner_id: PartnerIds.BILLION_CONNECT,
  //             tariff_id: item.tariff_id,
  //             main_region_id: item?.region_id,
  //           },
  //         });

  //         const body = {
  //           channelOrderId: newSim.id.toString(),
  //           email: basket.user.email || undefined,
  //           subOrderList: [
  //             {
  //               channelSubOrderId: item.id.toString(),
  //               deviceSkuId: item.tariff.sku_id,
  //               planSkuCopies: '1',
  //               number: '1',
  //             },
  //           ],
  //         };

  //         response = await this.billionConnect.createEsimOrder(body);
  //         // response = {
  //         //   tradeCode: '1000',
  //         //   tradeMsg: '成功',
  //         //   tradeData: {
  //         //     channelOrderId: '137',
  //         //     orderId: '2756382091550128',
  //         //     subOrderList: [
  //         //       {
  //         //         subOrderId: '1756382091554129',
  //         //         channelSubOrderId: '93',
  //         //       },
  //         //     ],
  //         //   },
  //         // };
  //

  //         let status = true;
  //         if (response.tradeCode !== '1000') {
  //           status = false;
  //         }

  //         await this.prisma.sims.update({
  //           where: {
  //             id: newSim.id,
  //           },
  //           data: {
  //             status: status ? OrderStatus.NOTIFY_COUPON : OrderStatus.FAILED,
  //             response: Object.assign(newSim?.response, response),
  //             partner_order_id: response?.tradeData?.orderId,
  //           },
  //         });

  //         if (status) {
  //           await this.telegramBotService.notifyOrderSuccess({
  //             partnerId: 2,
  //             orderId: newOrder.id,
  //             esimId: newSim.id,
  //             date: new Date().toISOString(),
  //             client: {
  //               name: newOrder.user.name,
  //               email: newOrder.user.email,
  //             },
  //             tradeCode: response?.tradeCode,
  //             providerOrderId: response?.tradeData?.orderId,
  //             response,
  //           });
  //         } else {
  //           await this.telegramBotService.notifyOrderError({
  //             partnerId: 2,
  //             orderId: newOrder.id,
  //             esimId: newSim.id,
  //             date: new Date().toISOString(),
  //             client: {
  //               name: newOrder.user.name,
  //               email: newOrder.user.email,
  //             },
  //             errorCode: response?.tradeCode,
  //             providerOrderId: response?.tradeData?.orderId,
  //             response,
  //           });
  //         }
  //       }
  //       orders.push(newOrder);
  //       responses.push({ order: newOrder, partnerResponse: response });
  //     } catch (error) {
  //       this.logger.info('Order item failed', error);
  //       await this.socketGateway.sendErrorOrderMessage(user_id, newOrder.id);
  //     }
  //   }

  //   await this.prisma.basketItem.deleteMany({
  //     where: { basket_id: basket.id },
  //   });

  //   return {
  //     success: true,
  //     message: 'Заказ оформлен (частичные ошибки возможны).',
  //     data: {
  //       order_id: newOrder.id,
  //     },
  //   };
  // }

  async create(user_id: number, transactionId: number) {
    const paid = await this.prisma.transaction.findFirst({
      where: { id: transactionId, user_id: user_id, status: 'SUCCESS' }, select: { id: true },
    });
    if (!paid) throw new BadRequestException('Confirmed payment required');

    this.logger.log('Creating order for user:', user_id);

    const newOrder = await this.prisma.order.findFirst({
      where: {
        transaction_id: transactionId,
      },
      select: {
        id: true,
        user: true,
        sims: {
          where: {
            status: OrderStatus.CREATED,
          },
          select: {
            id: true,
            status: true,
            tariff_id: true,
            partner_id: true,
            partner: { select: { identified_number: true } },
            tariff: {
              select: {
                id: true,
                sku_id: true,
                validity_period: true,
                partner_id: true,
              },
            },
          },
        },
      },
    });

    if (!newOrder) {
      throw new BadRequestException('Order not found for this transaction!');
    }

    await this.orderEvents.record({
      orderId: newOrder.id,
      event: 'order_processing_started',
      message: `Оплата подтверждена, начинаем выдачу (${newOrder.sims.length} eSIM)`,
    });

    // Prepare paytida yaratilgan SIMlar (CREATED status) – partnerlarga jo‘natamiz
    // const existingSims = await this.prisma.sims.findMany({
    //   where: {
    //     order_id: newOrder.id,
    //     status: OrderStatus.CREATED,
    //   },
    //   select: {
    //     id: true,
    //     tariff_id: true,
    //     partner_id: true,
    //     tariff: { select: { sku_id: true, validity_period: true } },
    //   },
    // });

    if (newOrder.sims.length > 0) {
      let hasFailedSims = false;

      for (const sim of newOrder.sims) {


        try {
          const item = {
            id: sim.id,
            order_id: newOrder.id,
            tariff_id: sim.tariff_id,
            tariff: sim.tariff,
            partner_id: sim.partner_id,
            user: { name: newOrder.user.name, email: newOrder.user.email },
          };
          if (sim.partner.identified_number === PartnerIds.JOYTEL) {
            const success = await this.createSimsService.processJoyTel(newOrder.id, newOrder.user.id, item);
            hasFailedSims = hasFailedSims || !success;
          } else if (sim.partner.identified_number === PartnerIds.BILLION_CONNECT) {
            const success = await this.createSimsService.processBillion(newOrder.id, newOrder.user.id, item);
            hasFailedSims = hasFailedSims || !success;
          } else if (sim.partner.identified_number === PartnerIds.MOBILINE) {
            const success = await this.mobiline.submit(newOrder.id, item);
            hasFailedSims = hasFailedSims || !success;
          }
        } catch (error) {
          hasFailedSims = true;
          this.logger.info('Order item failed', error);
        }
      }
      await this.prisma.basketItem.deleteMany({
        where: { basket: { user_id: user_id } },
      });

      await this.prisma.order.update({
        where: {
          id: newOrder.id,
        },
        data: {
          status: hasFailedSims ? OrderStatus.FAILED : OrderStatus.COMPLETED,
        },
      });

      await this.orderEvents.record({
        orderId: newOrder.id,
        event: hasFailedSims ? 'order_has_failed_sims' : 'order_completed',
        severity: hasFailedSims ? 'warning' : 'info',
        message: hasFailedSims
          ? 'Не все eSIM выданы успешно — часть заказа упала на стороне партнёра'
          : 'Все eSIM заказа выданы',
      });

      if (hasFailedSims) {
        await this.socketGateway.sendErrorOrderMessage(user_id, newOrder.id);
      }

      return {
        success: !hasFailedSims,
        message: hasFailedSims ? 'При оформлении заказа произошла ошибка.' : 'Заказ оформлен.',
        data: { order_id: newOrder.id },
      };
    }

    // Eski flow: basketdan SIMlar yaratish (backward compatibility)
    // const basket = await this.prisma.basket.findFirst({
    //   where: { user_id: user_id },
    //   select: {
    //     id: true,
    //     user: {
    //       select: {
    //         id: true,
    //         is_verified: true,
    //         email: true,
    //       },
    //     },
    //     items: {
    //       select: {
    //         id: true,
    //         tariff_id: true,
    //         region_id: true,
    //         quantity: true,
    //         tariff: {
    //           select: {
    //             id: true,
    //             status: true,
    //             sku_id: true,
    //             partner_id: true,
    //           },
    //         },
    //       },
    //     },
    //   },
    // });

    // this.logger.log(`Bascet items for user ${user_id}: `, basket);

    // if (!basket || basket?.items?.length === 0) {
    //   throw new BadRequestException(basket_empty['ru']);
    // }

    // if (!basket.user.is_verified) {
    //   throw new BadRequestException(user_not_found['ru']);
    // }

    // for (const item of basket.items) {
    //   try {
    //     if (item.tariff.status !== Status.ACTIVE) {
    //       throw new ConflictException(`Пакет ${item.tariff.id} неактивен!`);
    //     }

    //     const partner_id = item.tariff.partner_id;
    //     const quantity = item.quantity ?? 1;

    //     for (let q = 0; q < quantity; q++) {
    //       if (partner_id === PartnerIds.JOYTEL) {
    //         await this.createSimsService.processJoyTel(newOrder.id, newOrder.user.id, item);
    //       }

    //       if (partner_id === PartnerIds.BILLION_CONNECT) {
    //         await this.createSimsService.processBillion(newOrder.id, newOrder.user.id, item);
    //       }
    //     }
    //   } catch (error) {
    //     this.logger.info('Order item failed', error);
    //     await this.socketGateway.sendErrorOrderMessage(user_id, newOrder.id);
    //   }
    // }

    // await this.prisma.basketItem.deleteMany({
    //   where: { basket_id: basket.id },
    // });

    // return {
    //   success: true,
    //   message: 'Заказ оформлен (частичные ошибки возможны).',
    //   data: { order_id: newOrder.id },
    // };
  }

  async getBasket(userId: number, lang: string) {
    const basket = await this.prisma.basket.findFirst({
      where: { user_id: userId, status: 'ACTIVE' },
      select: {
        items: {
          select: {
            id: true,
            price: true,
            quantity: true,
            tariff: {
              select: {
                id: true,
                name_ru: true,
                name_en: true,
                type: true,
                quantity_sms: true,
                quantity_minute: true,
                quantity_internet: true,
                validity_period: true,
                is_4g: true,
                is_5g: true,
                price_sell: true,
                regions: {
                  select: {
                    id: true,
                    [`name_${lang}`]: true,
                    image: true,
                    status: true,
                    created_at: true,
                  },
                },
                region_group: {
                  select: {
                    id: true,
                    name_ru: true,
                    name_en: true,
                    image: true,
                    status: true,
                    created_at: true,
                  },
                },
              },
            },
          },
          orderBy: {
            created_at: 'desc',
          },
        },
      },
    });

    if (!basket) {
      return {
        success: true,
        message: '',
        data: { items: [], total: 0 },
      };
    }

    const total = basket.items.reduce((sum, item) => sum + (item.price / 100) * item.quantity, 0);

    return {
      success: true,
      message: '',
      data: {
        items: basket.items.map((item) => ({
          id: item?.tariff?.id,
          name: item?.tariff?.[`name_${lang}`],
          price_sell: item.tariff?.price_sell ? item.tariff?.price_sell / 100 : item?.price,
          total_amount: Number(item.price / 100) * item.quantity,
          quantity_sms: item.tariff.quantity_sms,
          quantity_minute: item.tariff.quantity_minute,
          quantity_internet: item.tariff.quantity_internet * 1024,
          validity_period: item.tariff.validity_period,
          is_4g: item.tariff.is_4g,
          is_5g: item.tariff.is_5g,
          image: `${FilePath.REGION_GROUP_ICON}/${item.tariff?.region_group?.image}`,
          quantity: item.quantity,
          regions: item?.tariff?.regions?.map((region) => ({
            id: region?.id,
            name: region?.[`name_${lang}`],
            image: `${FilePath.REGION_ICON}/${region?.image}`,
          })),
        })),
        total,
      },
    };
  }

  async addItemsToBasket(data: AddToBasket[], userId: number, lang: string) {
    let basket = await this.prisma.basket.findFirst({
      where: { user_id: userId, status: 'ACTIVE' },
    });

    if (!basket) {
      basket = await this.prisma.basket.create({
        data: { user_id: userId, status: 'ACTIVE' },
      });
    }

    for (const item of data) {
      const tariff = await this.prisma.tariff.findUnique({
        where: { id: item.tariff_id, hide_site: false, status: Status.ACTIVE, deleted_at: null },
      });

      if (!tariff) {
        throw new NotFoundException('Tariff not found');
      }

      const existingItem = await this.prisma.basketItem.findFirst({
        where: {
          basket_id: basket.id,
          tariff_id: item.tariff_id, // ❗ region olib tashlandi
        },
      });

      if (existingItem) {
        await this.prisma.basketItem.update({
          where: { id: existingItem.id },
          data: { quantity: existingItem.quantity + item.quantity },
        });
      } else {
        await this.prisma.basketItem.create({
          data: {
            basket_id: basket.id,
            tariff_id: item.tariff_id,
            quantity: item.quantity,
            price: tariff?.price_sell,
          },
        });
      }
    }

    return this.getBasket(userId, lang);
  }

  async addToBasket(data: AddToBasket, userId: number, lang: string) {
    let basket = await this.prisma.basket.findFirst({
      where: { user_id: userId, status: 'ACTIVE' },
    });

    if (!basket) {
      basket = await this.prisma.basket.create({
        data: { user_id: userId, status: 'ACTIVE' },
      });
    }

    // const region = await this.prisma.region.findUnique({
    //   where: { id: data.region_id },
    // });

    // if (!region) {
    //   throw new NotFoundException('Region not found');
    // }

    const tariff = await this.prisma.tariff.findUnique({
      where: { id: data.tariff_id, hide_site: false, status: Status.ACTIVE, deleted_at: null },
    });

    if (!tariff) {
      throw new NotFoundException('Tariff not found');
    }

    const existingItem = await this.prisma.basketItem.findFirst({
      where: {
        basket_id: basket.id,
        // region_id: data.region_id,
        tariff_id: data.tariff_id,
      },
    });

    if (existingItem) {
      await this.prisma.basketItem.update({
        where: { id: existingItem.id },
        data: { quantity: existingItem.quantity + data.quantity },
      });
    } else {
      await this.prisma.basketItem.create({
        data: {
          basket_id: basket.id,
          // region_id: data.region_id,
          tariff_id: data.tariff_id,
          quantity: data.quantity,
          price: tariff?.price_sell,
        },
      });
    }

    return this.getBasket(userId, lang);
  }

  async removeFromBasket(data: { tariff_id: number }, userId: number, lang: string) {
    const basket = await this.prisma.basket.findFirst({
      where: { user_id: userId, status: 'ACTIVE' },
    });

    if (!basket) throw new NotFoundException('Basket not found');

    const item = await this.prisma.basketItem.findFirst({
      where: {
        basket_id: basket.id,
        tariff_id: data.tariff_id,
        // region_id: data.region_id,
      },
    });

    if (!item) throw new NotFoundException('Item not found');

    await this.prisma.basketItem.delete({ where: { id: item.id } });

    return this.getBasket(userId, lang);
  }

  async decreaseQuantity(data: { tariff_id: number }, userId: number, lang: string) {
    const basket = await this.prisma.basket.findFirst({
      where: {
        user_id: userId,
        status: Status.ACTIVE,
      },
    });

    if (!basket) {
      throw new NotFoundException('Basket not found!');
    }

    const item = await this.prisma.basketItem.findFirst({
      where: {
        basket_id: basket.id,
        tariff_id: data.tariff_id,
      },
    });

    if (!item) {
      throw new NotFoundException('Item not found');
    }

    if (item.quantity > 1) {
      await this.prisma.basketItem.update({
        where: { id: item.id },
        data: { quantity: item.quantity - 1 },
      });
    } else {
      await this.prisma.basketItem.delete({ where: { id: item.id } });
    }

    return this.getBasket(userId, lang);
  }

  async redeemCoupon(data: JoyTelCallbackResponse) {
    this.logger.log('JoyTel Redeem Coupon received');

    const sim = await this.prisma.sims.findFirst({
      where: {
        order_tid: data.orderTid,
        order_code: data.orderCode,
      },
    });

    if (!sim) {
      throw new BadRequestException('Order not found');
    }

    await this.orderEvents.record({
      simId: sim.id,
      orderId: sim.order_id,
      partnerId: sim.partner_id,
      event: 'joytel_snpin_callback_received',
      message: 'JoyTel прислал колбэк с snPin (/order/joytel/callback)',
      meta: { orderTid: data.orderTid, orderCode: data.orderCode },
    });

    const items = data.itemList ? Object.values(data.itemList) : [];

    if (items.length === 0) {
      throw new BadRequestException('Item list is empty');
    }

    const snList = items.flatMap((item) => (item.snList ? Object.values(item.snList) : [])).filter(Boolean);

    if (snList.length === 0) {
      throw new BadRequestException('No valid SN data found');
    }

    const firstSn = snList[0];
    const productCode = items[0].productCode;

    /**
     * Атомарный захват шага REDEEM_COUPON -> NOTIFY_COUPON.
     * Этот же snPin может прийти раньше проактивным запросом сразу после
     * отправки заказа (см. CreateSimService.processJoyTel) — если статус уже
     * ушёл дальше, этот колбэк просто опоздал, и повторно запрашивать QR не нужно
     * (JoyTel может расценить повторный /coupon/redeem как ошибку или отдать
     * тот же купон второй раз впустую).
     */
    const claimed = await this.prisma.sims.updateMany({
      where: { id: sim.id, status: OrderStatus.REDEEM_COUPON },
      data: {
        sn_code: firstSn.snCode,
        sn_pin: firstSn.snPin,
        // Серийный PUK JoyTel хранится отдельно: puk_1 ниже перезапишет
        // колбэк notifyCoupon обычным PUK симки, и значение потеряется.
        sn_puk: firstSn.snPuk || null,
        pin_1: firstSn.snPin,
        puk_1: firstSn.snPuk || null,
        uid: firstSn.snCode,
        product_code: productCode,
        status: OrderStatus.NOTIFY_COUPON,
      },
    });

    if (claimed.count === 0) {
      await this.orderEvents.record({
        simId: sim.id,
        orderId: sim.order_id,
        partnerId: sim.partner_id,
        event: 'joytel_snpin_callback_raced_query',
        message: 'snPin уже был применён раньше (проактивный запрос опередил колбэк) — повторный запрос QR пропущен',
      });
      return { code: '000', mesg: 'Success' };
    }

    try {
      await this.joyTel.redeemCouponForQrCode(firstSn.snPin);
      await this.orderEvents.record({
        simId: sim.id,
        orderId: sim.order_id,
        partnerId: sim.partner_id,
        event: 'joytel_qr_requested',
        message: 'Запрос QR отправлен в JoyTel (/coupon/redeem)',
      });
    } catch (error) {
      // Не бросаем дальше: JoyTel получил бы 500 на свой же колбэк о snPin и,
      // вероятно, повторил бы его — а snPin уже сохранён. Фиксируем ошибку в
      // истории, чтобы было видно, что заказ встал именно на этом шаге.
      await this.orderEvents.record({
        simId: sim.id,
        orderId: sim.order_id,
        partnerId: sim.partner_id,
        event: 'joytel_qr_request_failed',
        severity: 'error',
        message: error?.message ?? String(error),
      });
    }

    return {
      code: '000',
      mesg: 'Success',
    };
  }

  async notifyCoupon(data: NotifyResponseJoyTel) {
    this.logger.log('JoyTel Notify Coupon received');
    const sim = await this.prisma.sims.findFirst({
      where: {
        sn_pin: data.data.coupon,
      },
    });

    if (!sim) {
      throw new BadRequestException('order not found!');
    }

    const updatedOrder = await this.prisma.sims.update({
      where: {
        id: sim.id,
      },
      data: {
        coupon: data.data.coupon,
        qrcode_type: data.data.qrcodeType,
        qrcode: data.data.qrcode,
        cid: data.data.cid,
        iccid: data.data.cid,
        sale_plan_name: data.data.salePlanName,
        sale_plan_days: data.data.salePlanDays.toString(),
        pin_1: data.data.pin1,
        pin_2: data.data.pin2,
        puk_1: data.data.puk1,
        puk_2: data.data.puk2,
        status: OrderStatus.COMPLETED,
      },
      include: {
        user: true,
        tariff: true,
      },
    });

    await this.orderEvents.record({
      simId: updatedOrder.id,
      orderId: updatedOrder.order_id,
      partnerId: updatedOrder.partner_id,
      event: 'joytel_qr_callback_received',
      message: 'JoyTel прислал QR-код (/order/notify/coupon/redeem) — eSIM готова',
      meta: { cid: data.data.cid, qrcodeType: data.data.qrcodeType },
    });

    try {
      await this.socketGateway.sendOrderMessage(sim.user_id, updatedOrder.id, updatedOrder.qrcode);

      const qrBuffer = await this.qrService.generateQrWithLogo(updatedOrder.qrcode);
      await this.telegramBotService.notifySimActivated({
        orderId: updatedOrder.order_id,
        esimId: updatedOrder.id,
        date: new Date().toISOString(),
        client: {
          name: updatedOrder.user.name ?? '—',
          email: updatedOrder.user.email ?? '—',
          phone: updatedOrder.user.phone_number ?? undefined,
        },
        sim: {
          cid: updatedOrder.cid ?? updatedOrder.iccid ?? '—',
          snPin: updatedOrder.sn_pin ?? '—',
          snCode: updatedOrder.sn_code ?? updatedOrder.iccid ?? '—',
          snPuk: updatedOrder.sn_puk,
          status: updatedOrder.status,
        },
        qrBuffer,
      });

      const fasturl = generateFastEsimInstallmentString(updatedOrder.qrcode);
      const html = newOrderMessage(
        'Клиент',
        updatedOrder.id,
        fasturl,
        updatedOrder.tariff.name_ru,
        updatedOrder.tariff.quantity_internet,
        updatedOrder.tariff.quantity_minute,
        updatedOrder.tariff.quantity_sms,
        updatedOrder?.pin_1,
        updatedOrder?.pin_2,
        updatedOrder?.puk_1,
        updatedOrder?.puk_2,
      );
      if (!updatedOrder.reseller_order_id && updatedOrder.user?.email) {
        try { await sendEsimReadyMail(updatedOrder.user.email, updatedOrder.id, qrBuffer, { tariffName: updatedOrder.tariff.name_ru, dataGb: updatedOrder.tariff.quantity_internet }); }
        catch { this.logger.warn('eSIM issued; email delivery failed'); }
      }
      // B2B-eSIM не кладём в публичный /uploads/qr: путь перечислим по id
      if (!updatedOrder.reseller_order_id) saveQrCode(updatedOrder.id, qrBuffer);
    } catch (error) {
      // БД уже обновлена в COMPLETED — это сбой в уведомлениях/сохранении QR,
      // а не в самой выдаче. Если бросить исключение, JoyTel получит 500 на
      // уже успешно обработанный колбэк и будет повторять его бесконечно.
      this.logger.error('JoyTel notifyCoupon: пост-обработка после выдачи упала', error);
      await this.orderEvents.record({
        simId: updatedOrder.id,
        orderId: updatedOrder.order_id,
        partnerId: updatedOrder.partner_id,
        event: 'joytel_qr_callback_post_processing_failed',
        severity: 'error',
        message: error?.message ?? String(error),
      });
    }

    return {
      code: '000',
      mesg: 'Success',
    };
  }

  async bcCallback(data: BillionConnectCallbackResponse) {
    this.logger.log('BillionConnect callback received');


    const sim = await this.prisma.sims.findUnique({
      where: {
        id: Number(data?.tradeData?.channelOrderId),
      },
    });

    if (!sim) {
      this.logger.error(
        `Error while execute BC callback can not find sim with that id: ${data?.tradeData?.channelOrderId}`,
      );
      throw new NotFoundException(order_not_found['en']);
    }

    const updatedSim = await this.prisma.sims.update({
      where: {
        id: sim.id,
      },
      data: {
        uid: data?.tradeData?.subOrderList?.[0]?.uid,
        iccid: data?.tradeData?.subOrderList?.[0]?.iccid,
        sub_order_id: data?.tradeData?.subOrderList?.[0]?.subOrderId,
        pin_1: data?.tradeData?.subOrderList?.[0]?.pin,
        puk_1: data?.tradeData?.subOrderList?.[0]?.puk,
        product_expire_date: data?.tradeData?.subOrderList?.[0]?.validTime,
        channel_sub_order_id: data?.tradeData?.subOrderList?.[0]?.channelSubOrderId,
        msisdn: data?.tradeData?.subOrderList?.[0]?.msisdn,
        apn: data?.tradeData?.subOrderList?.[0]?.apn,
        status: OrderStatus.COMPLETED,
        channel_order_id: data?.tradeData?.channelOrderId,
        order_code: data?.tradeData?.orderId,
        qrcode: data?.tradeData?.subOrderList?.[0]?.qrCodeContent,
        qrcode_type: 0,
      },
      include: {
        user: true,
        tariff: true,
      },
    });

    await this.orderEvents.record({
      simId: updatedSim.id,
      orderId: updatedSim.order_id,
      partnerId: updatedSim.partner_id,
      event: 'billionconnect_callback_received',
      message: 'BillionConnect прислал финальный колбэк (/order/bc/callback) — eSIM готова',
      meta: { channelOrderId: data?.tradeData?.channelOrderId, orderId: data?.tradeData?.orderId },
    });

    try {
      await this.socketGateway.sendOrderMessage(sim.user_id, updatedSim.id, updatedSim.qrcode);

      const qrBuffer = await this.qrService.generateQrWithLogo(updatedSim.qrcode);
      await this.telegramBotService.notifySimActivated({
        orderId: updatedSim.order_id,
        esimId: updatedSim.id,
        date: new Date().toISOString(),
        client: {
          name: updatedSim.user.name ?? '—',
          email: updatedSim.user.email ?? '—',
          phone: updatedSim.user.phone_number ?? undefined,
        },
        sim: {
          cid: updatedSim.iccid ?? '—',
          snPin: updatedSim.sn_pin ?? '—',
          snCode: updatedSim.sn_code ?? updatedSim.iccid ?? '—',
          snPuk: updatedSim.sn_puk,
          status: updatedSim.status,
        },
        qrBuffer,
      });

      const fasturl = generateFastEsimInstallmentString(updatedSim.qrcode);
      const html = newOrderMessage(
        'Клиент',
        updatedSim.id,
        fasturl,
        updatedSim.tariff.name_ru,
        updatedSim.tariff.quantity_internet,
        updatedSim.tariff.quantity_minute,
        updatedSim.tariff.quantity_sms,
        updatedSim?.pin_1,
        updatedSim?.pin_2,
        updatedSim?.puk_1,
        updatedSim?.puk_2,
      );
      if (!updatedSim.reseller_order_id && updatedSim.user?.email) {
        try { await sendEsimReadyMail(updatedSim.user.email, updatedSim.id, qrBuffer, { tariffName: updatedSim.tariff.name_ru, dataGb: updatedSim.tariff.quantity_internet }); }
        catch { this.logger.warn('eSIM issued; email delivery failed'); }
      }
      if (!updatedSim.reseller_order_id) saveQrCode(updatedSim.id, qrBuffer);
    } catch (error) {
      // БД уже обновлена в COMPLETED — см. аналогичный комментарий в notifyCoupon.
      this.logger.error('BillionConnect bcCallback: пост-обработка после выдачи упала', error);
      await this.orderEvents.record({
        simId: updatedSim.id,
        orderId: updatedSim.order_id,
        partnerId: updatedSim.partner_id,
        event: 'billionconnect_callback_post_processing_failed',
        severity: 'error',
        message: error?.message ?? String(error),
      });
    }

    return {
      tradeCode: '1000',
      tradeMsg: 'Success',
    };
  }

  async getUsage(simId: number) {
    console.log(simId);

    const sim = await this.prisma.sims.findUnique({
      where: {
        id: simId,
      },
      select: {
        id: true,
        channel_order_id: true,
        channel_sub_order_id: true,
        iccid: true,
        coupon: true,
        order_code: true,
        tariff: {
          select: {
            id: true,
            sku_id: true,
          },
        },
        partner: {
          select: {
            id: true,
            identified_number: true,
          },
        },
      },
    });

    if (!sim) {
      throw new NotFoundException(partner_not_found['ru']);
    }
    let response;

    if (sim?.partner?.identified_number === PartnerIds.JOYTEL) {
      response = await this.joyTel.getUsage({ coupon: sim?.coupon });

    }
    if (sim?.partner?.identified_number === PartnerIds.BILLION_CONNECT) {
      response = await this.billionConnect.getUsage({
        orderId: sim?.order_code,
        // channelOrderId: sim?.channel_order_id,
        iccid: sim?.iccid,
        // language: 2,
      });
    }
    return {
      success: true,
      message: true,
      data: response,
    };
  }

  update(id: number, updateOrderDto: UpdateOrderDto) {
    return `This action updates a #${id} order`;
  }

  remove(id: number) {
    return `This action removes a #${id} order`;
  }
}
