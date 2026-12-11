import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { CreateTariffDto, GetTarifftDto, UpdateTariffDto } from './dto';
import { paginate } from '@helpers';
import { PrismaService } from '@prisma';
import { Prisma, Status } from '@prisma/client';
import {
  tariff_not_found,
  tariff_create_success,
  tariff_update_success,
  tariff_delete_success,
  FilePath,
} from '@constants';

@Injectable()
export class TariffService {
  constructor(private readonly prisma: PrismaService) {}
  async findAll(query: GetTarifftDto, lang: string) {
    const where: any = {};
    if (query?.type && query?.type === 'popular') {
      where.is_popular = true;
    }
    if (query?.type && query?.type === 'local') {
      where.is_local = true;
    }
    if (query?.type && query?.type === 'regional') {
      where.is_regional = true;
    }
    if (query?.type && query?.type === 'global') {
      where.is_global = true;
    }
    const { data, ...meta } = await paginate('tariff', {
      page: query?.page,
      size: query?.size,
      filter: query?.filters,
      sort: query?.sort,
      where: {
        status: Status.ACTIVE,
        hide_site: false,
        ...where,
        deleted_at: {
          equals: null,
        },
      },
      select: {
        id: true,
        [`name_${lang}`]: true,
        [`title_${lang}`]: true,
        status: true,
        is_popular: true,
        is_4g: true,
        is_5g: true,
        is_local: true,
        is_global: true,
        is_regional: true,
        quantity_sms: true,
        quantity_minute: true,
        quantity_internet: true,
        validity_period: true,
        price_sell: true,
        partner_id: true,
        regions: {
          select: {
            id: true,
            [`name_${lang}`]: true,
            image: true,
            status: true,
            created_at: true,
          },
        },
        created_at: true,
      },
    });

    return {
      success: true,
      message: 'success',
      data: data?.map((tariff: any) => ({
        id: tariff?.id,
        name: tariff?.[`name_${lang}`],
        title: tariff?.[`title_${lang}`],
        description: tariff?.[`description_${lang}`],
        status: tariff?.status,
        is_popular: tariff?.is_popular,
        is_4g: tariff?.is_4g,
        is_5g: tariff?.is_5g,
        is_local: tariff?.is_local,
        is_global: tariff?.is_global,
        is_regional: tariff?.is_regional,
        quantity_sms: tariff?.quantity_sms,
        quantity_minute: tariff?.quantity_minute,
        quantity_internet: tariff?.quantity_internet,
        validity_period: tariff?.validity_period,
        price_sell: tariff?.price_sell / 100,
        regions: tariff?.regions?.map((region) => ({
          id: region?.id,
          name: region?.[`name_${lang}`],
          image: `${FilePath.REGION_ICON}/${region?.image}`,
          status: region?.status,
          created_at: region?.created_at,
        })),
        created_at: tariff?.created_at,
      })),
      ...meta,
    };
  }

  async findAllAdmin(query: GetTarifftDto) {
    const search = query?.search?.trim();
    const where: Prisma.TariffWhereInput = {
      deleted_at: {
        equals: null,
      },
      ...(query?.hide_site && { hide_site: query.hide_site === 'true' }),
      ...(search && {
        OR: [
          { name_ru: { contains: search, mode: 'insensitive' } },
          { name_en: { contains: search, mode: 'insensitive' } },
          { title_ru: { contains: search, mode: 'insensitive' } },
          { title_en: { contains: search, mode: 'insensitive' } },
          { sku_id: { contains: search, mode: 'insensitive' } },
        ],
      }),
    };

    const tariffs = await paginate('tariff', {
      page: query?.page,
      size: query?.size,
      filter: query?.filters,
      sort: query?.sort,
      where,
      select: {
        id: true,
        name_ru: true,
        name_en: true,
        title_ru: true,
        title_en: true,
        status: true,
        is_popular: true,
        hide_site: true,
        is_4g: true,
        is_5g: true,
        is_local: true,
        is_global: true,
        is_regional: true,
        quantity_sms: true,
        quantity_minute: true,
        quantity_internet: true,
        validity_period: true,
        price_sell: true,
        price_arrival: true,
        sku_id: true,
        cashback_percent: true,
        region_group_id: true,
        partner_id: true,
        regions: {
          select: {
            id: true,
            name_ru: true,
            name_en: true,
            status: true,
            image: true,
            created_at: true,
          },
        },
        partner: {
          select: {
            id: true,
            status: true,
            name_ru: true,
            identified_number: true,
            created_at: true,
          },
        },
        created_at: true,
      },
    });

    return {
      success: true,
      message: 'Тарифы успешно найдены!',
      ...tariffs,
      data: tariffs?.data?.map((tariff: any) => ({
        id: tariff?.id,
        name_ru: tariff?.name_ru,
        name_en: tariff?.name_en,
        title_ru: tariff?.title_ru,
        title_en: tariff?.title_en,
        status: tariff?.status,
        is_popular: tariff?.is_popular,
        hide_site: tariff?.hide_site,
        partner_id: tariff?.partner_id,
        is_4g: tariff?.is_4g,
        is_5g: tariff?.is_5g,
        is_local: tariff?.is_local,
        is_global: tariff?.is_global,
        is_regional: tariff?.is_regional,
        quantity_sms: tariff?.quantity_sms,
        quantity_minute: tariff?.quantity_minute,
        quantity_internet: tariff?.quantity_internet,
        validity_period: tariff?.validity_period,
        price_sell: tariff?.price_sell / 100,
        price_arrival: tariff?.price_arrival / 100,
        cashback_percent: tariff?.cashback_percent,
        sku_id: tariff?.sku_id,
        region_group_id: tariff?.region_group_id,
        regions: tariff?.regions?.map((region) => ({
          id: region?.id,
          name_ru: region?.name_ru,
          name_en: region?.name_en,
          image: `${FilePath.REGION_ICON}/${region?.image}`,
          status: region?.status,
          created_at: region?.created_at,
        })),
        created_at: tariff?.created_at,
      })),
    };
  }

  async findOne(id: number, lang: string) {
    const tariffs: any = await this.prisma.tariff.findUnique({
      where: {
        id: id,
        status: Status.ACTIVE,
        hide_site: false,
        deleted_at: {
          equals: null,
        },
      },
      select: {
        id: true,
        [`name_${lang}`]: true,
        [`title_${lang}`]: true,
        status: true,
        is_popular: true,
        is_4g: true,
        is_5g: true,
        quantity_sms: true,
        quantity_minute: true,
        quantity_internet: true,
        validity_period: true,
        price_sell: true,
        created_at: true,
        regions: {
          select: {
            id: true,
            [`name_${lang}`]: true,
            created_at: true,
          },
        },
      },
    });

    if (!tariffs) {
      throw new NotFoundException(tariff_not_found['ru']);
    }
    console.log();

    return {
      success: true,
      data: {
        id: tariffs?.id,
        name: tariffs?.[`name_${lang}`],
        title: tariffs?.[`title_${lang}`],
        status: tariffs?.status,
        is_popular: tariffs?.is_popular,
        is_4g: tariffs?.is_4g,
        is_5g: tariffs?.is_5g,
        quantity_sms: tariffs?.quantity_sms,
        quantity_minute: tariffs?.quantity_minute,
        quantity_internet: tariffs?.quantity_internet,
        validity_period: tariffs?.validity_period,
        price_sell: tariffs?.price_sell / 100,
        regions: tariffs?.regions?.map((region) => ({
          id: region?.id,
          name: region?.[`name_${lang}`],
        })),
      },
    };
  }

  async findOneAdmin(id: number) {
    const tariff = await this.prisma.tariff.findUnique({
      where: {
        id: id,
        deleted_at: {
          equals: null,
        },
      },
      select: {
        id: true,
        name_ru: true,
        name_en: true,
        title_ru: true,
        title_en: true,
        status: true,
        is_popular: true,
        hide_site: true,
        is_4g: true,
        is_5g: true,
        quantity_sms: true,
        quantity_minute: true,
        quantity_internet: true,
        validity_period: true,
        price_sell: true,
        price_arrival: true,
        sku_id: true,
        cashback_percent: true,
        regions: {
          select: {
            id: true,
            name_ru: true,
            name_en: true,
            status: true,
            created_at: true,
          },
        },
        partner: {
          select: {
            id: true,
            status: true,
            name_ru: true,
            identified_number: true,
            created_at: true,
          },
        },
        created_at: true,
      },
    });

    if (!tariff) {
      throw new NotFoundException(tariff_not_found['ru']);
    }

    return {
      success: true,
      message: 'Тариф успешно найден!',
      data: {
        ...tariff,
        price_sell: tariff?.price_sell / 100,
        price_arrival: tariff?.price_arrival / 100,
      },
    };
  }

  async create(data: CreateTariffDto) {
    const regionGroups = await this.prisma.regionGroup.findMany({
      where: {
        id: data.region_group_id,
      },
      select: {
        id: true,
        regions: {
          select: {
            id: true,
          },
        },
      },
    });

    if (regionGroups.length === 0 || !regionGroups) {
      throw new NotFoundException('Группа регионов не найдена!');
    }

    const regionIds = regionGroups.flatMap((group) => group.regions.map((region) => ({ id: region.id })));

    await this.prisma.tariff.create({
      data: {
        name_ru: data.name_ru,
        name_en: data.name_en,
        title_ru: data.title_ru,
        title_en: data.title_en,
        status: data.status as Status,
        partner_id: data.partner_id,
        is_popular: data?.is_popular,
        hide_site: data.hide_site ?? false,
        is_4g: data?.is_4g,
        is_5g: data?.is_5g,
        quantity_sms: data?.quantity_sms,
        quantity_minute: data?.quantity_minute,
        quantity_internet: data?.quantity_internet,
        validity_period: data?.validity_period,
        price_sell: data?.price_sell * 100,
        price_arrival: data?.price_arrival * 100,
        sku_id: data?.sku_id,
        cashback_percent: data?.cashback_percent,
        is_global: data?.is_global,
        is_local: data?.is_local,
        is_regional: data?.is_regional,
        region_group_id: data?.region_group_id,
        regions: {
          connect: regionIds,
        },
      },
    });

    return {
      success: true,
      message: tariff_create_success['ru'],
      data: null,
    };
  }

  async update(id: number, data: UpdateTariffDto) {
    const tariff = await this.prisma.tariff.findUnique({
      where: {
        id: id,
        deleted_at: {
          equals: null,
        },
      },
      include: {
        regions: true,
      },
    });

    if (!tariff) {
      throw new NotFoundException(tariff_not_found['ru']);
    }
    let regionGroups;
    if (data?.region_group_id) {
      regionGroups = await this.prisma.regionGroup.findMany({
        where: {
          id: data.region_group_id,
        },
        select: {
          id: true,
          regions: {
            select: {
              id: true,
            },
          },
        },
      });

      if (regionGroups.length === 0 || !regionGroups) {
        throw new NotFoundException('Группа регионов не найдена!');
      }
    }

    const regionIds = regionGroups?.flatMap((group) => group.regions.map((region) => ({ id: region.id })));

    await this.prisma.tariff.update({
      where: {
        id: id,
      },
      data: {
        name_ru: data.name_ru ?? tariff.name_ru,
        name_en: data.name_en ?? tariff.name_en,
        title_ru: data.title_ru ?? tariff.title_ru,
        title_en: data.title_en ?? tariff.title_en,
        status: (data.status as Status) ?? tariff.status,
        partner_id: data.partner_id ?? tariff.partner_id,
        is_popular: data.is_popular ?? tariff.is_popular,
        hide_site: data.hide_site ?? tariff.hide_site,
        is_4g: data.is_4g ?? tariff.is_4g,
        is_5g: data.is_5g ?? tariff.is_5g,
        quantity_sms: data.quantity_sms ?? tariff.quantity_sms,
        quantity_minute: data.quantity_minute ?? tariff.quantity_minute,
        quantity_internet: data.quantity_internet ?? tariff.quantity_internet,
        validity_period: data.validity_period ?? tariff.validity_period,
        price_sell: data.price_sell ? data.price_sell * 100 : tariff.price_sell,
        price_arrival: data.price_arrival ? data?.price_arrival * 100 : tariff.price_arrival,
        sku_id: data.sku_id ?? tariff.sku_id,
        cashback_percent: data.cashback_percent ?? tariff.cashback_percent,
        region_group_id: data?.region_group_id ?? tariff.region_group_id,
        is_global: data?.is_global ?? tariff.is_global,
        is_regional: data?.is_regional ?? tariff.is_regional,
        is_local: data?.is_local ?? tariff.is_local,
        ...(regionIds ? { regions: { set: regionIds } } : {}),

        updated_at: new Date(),
      },
    });

    return {
      success: true,
      message: tariff_update_success['ru'],
      data: null,
    };
  }

  async changeStatusTariff(id: number, status: Status) {
    const tariff = await this.prisma.tariff.findUnique({
      where: {
        id: id,
        deleted_at: {
          equals: null,
        },
      },
    });

    if (!tariff) {
      throw new NotFoundException(tariff_not_found['ru']);
    }

    if (status === tariff.status) {
      throw new BadRequestException(`Статус тарифа ${tariff.status} уже установлен!`);
    }

    await this.prisma.tariff.update({
      where: {
        id: id,
      },
      data: {
        status: status,
      },
    });

    return {
      success: true,
      message: 'Статус тарифа успешно обновлен!',
      data: null,
    };
  }

  // async changeStatusPackage(id: number, status: Status) {
  //   const packageData = await this.prisma.package.findUnique({
  //     where: {
  //       id: id,
  //     },
  //   });

  //   if (!packageData) {
  //     throw new NotFoundException('Пакет с указанным идентификатором не найдена!');
  //   }

  //   if (status === packageData.status) {
  //     throw new BadRequestException(`Статус пакета ${packageData.status} уже установлен!`);
  //   }

  //   await this.prisma.package.update({
  //     where: {
  //       id: packageData.id,
  //     },
  //     data: {
  //       status: status,
  //     },
  //   });

  //   return {
  //     status: HttpStatus.OK,
  //     message: 'Статус пакета успешно обновлен!',
  //   };
  // }

  async remove(id: number) {
    const service = await this.prisma.tariff.findUnique({
      where: {
        id: id,
      },
    });

    if (!service) {
      throw new NotFoundException(tariff_not_found['ru']);
    }

    await this.prisma.tariff.update({
      where: {
        id: service.id,
      },
      data: {
        deleted_at: new Date(),
        status: Status.INACTIVE,
      },
    });
    return {
      success: true,
      message: tariff_delete_success['ru'],
      data: null,
    };
  }

  // async removePackage(id: number) {
  //   const packageData = await this.prisma.package.findUnique({
  //     where: {
  //       id: id,
  //     },
  //   });

  //   if (!packageData) {
  //     throw new NotFoundException('Пакет с указанным идентификатором не найдена!');
  //   }

  //   await this.prisma.package.delete({
  //     where: {
  //       id: packageData.id,
  //     },
  //   });

  //   return {
  //     status: HttpStatus.NO_CONTENT,
  //     message: 'Пакет успешно удален!',
  //   };
  // }
}
