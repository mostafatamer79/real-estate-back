import { ForbiddenException } from '@nestjs/common';
import { ProviderService } from './provider.service';
import { Repository, DataSource } from 'typeorm';
import { User } from '../user/user-entity';
import { ServiceRequest } from '../service/service-request.entity';
import { Invoice } from '../financial/entities/invoice.entity';
import { SettingsService } from '../settings/settings.service';
import { providerRequestCategory } from './provider-category';

describe('provider opportunity browsing', () => {
  const setup = (
    profileOverrides: Record<string, unknown> = {},
    rows: Partial<ServiceRequest>[] = [],
  ) => {
    const query = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([rows, rows.length]),
    };
    const users = {
      findOne: jest.fn().mockResolvedValue({
        id: 'provider',
        isActive: true,
        nafathVerifiedAt: new Date(),
        providerProfile: {
          status: 'approved',
          categories: ['legal'],
          kind: 'general',
          deliveryModes: ['online'],
          ...profileOverrides,
        },
      }),
    };
    const requests = { createQueryBuilder: jest.fn().mockReturnValue(query) };
    const settings = { findOne: jest.fn().mockResolvedValue(null) };
    const service = new ProviderService(
      users as unknown as Repository<User>,
      requests as unknown as Repository<ServiceRequest>,
      {} as Repository<Invoice>,
      {} as DataSource,
      settings as unknown as SettingsService,
    );
    return { service, query };
  };

  it('applies legal scope, category, and service filters before pagination', async () => {
    const { service, query } = setup({ destination: 'legal', categories: ['legal'] });
    await service.opportunities('provider', 2, {
      scope: 'legal',
      category: 'legal_contracts',
      service: 'عقد بيع',
    });
    expect(query.andWhere).toHaveBeenCalledWith(expect.any(String), {
      browseCategory: 'legal_contracts',
    });
    expect(query.andWhere).toHaveBeenCalledWith('request.serviceType = :browseService', {
      browseService: 'عقد بيع',
    });
    expect(query.skip).toHaveBeenCalledWith(30);
    expect(query.andWhere.mock.invocationCallOrder.at(-1)).toBeLessThan(
      query.skip.mock.invocationCallOrder[0],
    );
  });

  it('prevents a legal-only provider from browsing marketing scope', async () => {
    const { service } = setup({ destination: 'legal', categories: ['legal_contracts'] });
    await expect(
      service.opportunities('provider', 1, { scope: 'marketing' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it.each(['legal', 'marketing'])('blocks general opportunities for %s specialists even without a version flag', async destination => {
    const { service } = setup({ destination, categories: [destination] });
    await expect(service.opportunities('provider', 1, { scope: 'services' })).rejects.toThrow(ForbiddenException);
  });

  it('uses legal scope by default for legacy notaries and retains legal_documentation filter', async () => {
    const { service, query } = setup({
      kind: 'notary',
      categories: ['legal_documentation'],
      city: 'الرياض',
    });
    await service.opportunities('provider', 1);
    const clauses = query.andWhere.mock.calls.map((c: any[]) => String(c[0])).join('\n');
    expect(clauses).toContain('legal_documentation');
  });

  it('shows general sanitized requests with canOffer false when provider has no matching grants', async () => {
    const { service } = setup(
      { onboardingVersion: 2, destination: 'services', categories: [], services: [] },
      [
        {
          id: 'req-1',
          category: 'postPurchase',
          serviceType: 'الغاز',
          city: 'الرياض',
          district: 'النرجس',
          quantity: 1,
          metadata: {},
          createdAt: new Date(),
        },
      ],
    );
    const result = await service.opportunities('provider', 1, { scope: 'services' });
    expect(result.items).toHaveLength(1);
    expect(result.items[0].canOffer).toBe(false);
  });

  it('classifies metadata-only branches and gives documentation priority', () => {
    expect(
      providerRequestCategory({ category: 'legal', serviceType: 'خدمة', metadata: { contractDetails: {} } }),
    ).toBe('legal_contracts');
    expect(
      providerRequestCategory({ category: 'legal', serviceType: 'عقد توثيق', metadata: { disputeType: 'test' } }),
    ).toBe('legal_documentation');
    expect(providerRequestCategory({ category: 'marketing', serviceType: 'توثيق' })).toBe('marketing');
  });
});
