import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { InfoTab } from './entities/info-tab.entity';
import { InfoBlock } from './entities/info-block.entity';
import { DEFAULT_INFO_BLOCKS, DEFAULT_INFO_TABS, IP_BLOCK, IP_KEY, IP_TAB } from './default-info-content';
import { CreateInfoTabDto } from './dto/create-info-tab.dto';
import { UpdateInfoTabDto } from './dto/update-info-tab.dto';
import { CreateInfoBlockDto } from './dto/create-info-block.dto';
import { UpdateInfoBlockDto } from './dto/update-info-block.dto';
import { PolicyVisibilityDto } from './dto/policy-visibility.dto';

const AGREEMENT_KEYS = ['terms', 'usage', 'privacy'];
const POLICY_KEYS = [...AGREEMENT_KEYS, IP_KEY];

@Injectable()
export class InfoContentService implements OnModuleInit {
  private readonly logger = new Logger(InfoContentService.name);
  private schemaReady = true;

  constructor(
    @InjectRepository(InfoTab) private readonly tabsRepo: Repository<InfoTab>,
    @InjectRepository(InfoBlock) private readonly blocksRepo: Repository<InfoBlock>,
  ) {}

  async onModuleInit() {
    await this.ensureSeeded({ failSilently: true });
    if (!this.schemaReady) return;
    // Upgrade populated installations without replacing any administrator edits.
    await this.tabsRepo.manager.transaction(async manager => {
      // Keep missing legacy sections editable without restoring deleted text.
      await manager.createQueryBuilder().insert().into(InfoTab)
        .values(DEFAULT_INFO_TABS.filter(tab => AGREEMENT_KEYS.includes(tab.key)))
        .orIgnore().execute();
      const result = await manager.createQueryBuilder().insert().into(InfoTab)
        .values(IP_TAB).orIgnore().returning('id').execute();
      const tabId = result.raw[0]?.id;
      if (!tabId) return;
      const { labelAr, labelEn, textAr, textEn, sortOrder } = IP_BLOCK;
      await manager.insert(InfoBlock, { tabId, labelAr, labelEn, textAr, textEn, sortOrder });
    });
  }

  private isMissingRelationError(error: unknown): boolean {
    return (
      !!error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: string }).code === '42P01'
    );
  }

  private async ensureSeeded(options?: { failSilently?: boolean }) {
    try {
      const tabCount = await this.tabsRepo.count();
      this.schemaReady = true;
      if (tabCount > 0) return;
      await this.seedDefaults();
    } catch (error) {
      if (this.isMissingRelationError(error) && options?.failSilently) {
        this.schemaReady = false;
        this.logger.warn(
          'Info content tables are missing. Policies are unavailable until the schema is created.',
        );
        return;
      }

      throw error;
    }
  }

  private async seedDefaults() {
    const existingTabs = await this.tabsRepo.find();
    const byKey = new Map<string, InfoTab>();

    for (const def of DEFAULT_INFO_TABS) {
      const match = existingTabs.find((t) => t.key === def.key);
      const tab = match
        ? match
        : await this.tabsRepo.save(
            this.tabsRepo.create({
              key: def.key,
              titleAr: def.titleAr,
              titleEn: def.titleEn,
              sortOrder: def.sortOrder ?? 0,
            }),
          );
      byKey.set(def.key, tab);
    }

    const blocks = DEFAULT_INFO_BLOCKS.map((b) => {
      const tab = byKey.get(b.tabKey)!;
      return this.blocksRepo.create({
        tabId: tab.id,
        labelAr: b.labelAr,
        labelEn: b.labelEn,
        textAr: b.textAr,
        textEn: b.textEn,
        sortOrder: b.sortOrder ?? 0,
      });
    });

    await this.blocksRepo.save(blocks);
  }

  async resetDefaults() {
    await this.blocksRepo.createQueryBuilder().delete().execute();
    await this.tabsRepo.createQueryBuilder().delete().execute();
    await this.seedDefaults();
    return this.getAll();
  }

  async getAll() {
    await this.ensureSeeded({ failSilently: true });
    if (!this.schemaReady) {
      throw new ServiceUnavailableException('Policy content unavailable');
    }

    const tabs = await this.tabsRepo.find({ order: { sortOrder: 'ASC', createdAt: 'ASC' } });
    const tabIds = tabs.map((t) => t.id);
    const blocks = tabIds.length
      ? await this.blocksRepo.find({ where: { tabId: In(tabIds) }, order: { sortOrder: 'ASC', createdAt: 'ASC' } })
      : [];
    return { tabs, blocks };
  }

  async getPublished() {
    const { tabs, blocks } = await this.getAll();
    const visible = tabs.filter(tab => POLICY_KEYS.includes(tab.key) && tab.isVisible);
    const keys = new Map(visible.map(tab => [tab.id, tab.key]));
    // Match unlabeled copies even when the standalone policy is currently hidden.
    const ipId = tabs.find(tab => tab.key === IP_KEY)?.id;
    const ipText = (block: Pick<InfoBlock, 'textAr' | 'textEn'>) =>
      JSON.stringify([block.textAr.trim(), block.textEn.trim()]);
    const copies = new Set(blocks.filter(block => block.tabId === ipId).map(ipText));
    copies.add(ipText(IP_BLOCK));
    const published = blocks.filter(block => {
      const key = keys.get(block.tabId);
      if (!key || !(block.textAr.trim() || block.textEn.trim())) return false;
      if (key === IP_KEY) return true;
      const label = block.labelAr + ' ' + block.labelEn;
      return !/(?:ال)?ملكية (?:ال)?فكرية|intellectual property/i.test(label) && !copies.has(ipText(block));
    });
    const populated = new Set(published.map(block => block.tabId));
    return { tabs: visible.filter(tab => populated.has(tab.id)), blocks: published };
  }

  async setVisibility({ target, visible }: PolicyVisibilityDto) {
    const keys = target === 'all' ? POLICY_KEYS : target === IP_KEY ? [IP_KEY] : AGREEMENT_KEYS;
    await this.tabsRepo.update({ key: In(keys) }, { isVisible: visible });
  }

  // Tabs CRUD
  async createTab(dto: CreateInfoTabDto) {
    const item = this.tabsRepo.create({ ...dto, sortOrder: dto.sortOrder ?? 0 });
    return this.tabsRepo.save(item);
  }

  async updateTab(id: string, dto: UpdateInfoTabDto) {
    const item = await this.tabsRepo.findOne({ where: { id } });
    if (!item) throw new NotFoundException('Tab not found');
    if (POLICY_KEYS.includes(item.key) && dto.key !== undefined && dto.key !== item.key) {
      throw new BadRequestException('Policy URLs are fixed');
    }
    Object.assign(item, dto);
    return this.tabsRepo.save(item);
  }

  async deleteTab(id: string) {
    const item = await this.tabsRepo.findOne({ where: { id } });
    if (!item) throw new NotFoundException('Tab not found');
    if (POLICY_KEYS.includes(item.key)) throw new BadRequestException('Hide the policy instead of deleting it');
    await this.tabsRepo.remove(item);
  }

  async reorderTabs(ids: string[]) {
    const items = await this.tabsRepo.find({ where: { id: In(ids) } });
    const byId = new Map(items.map((i) => [i.id, i]));
    const updates: InfoTab[] = [];
    ids.forEach((id, idx) => {
      const it = byId.get(id);
      if (!it) return;
      it.sortOrder = (idx + 1) * 10;
      updates.push(it);
    });
    await this.tabsRepo.save(updates);
    return this.getAll();
  }

  // Blocks CRUD
  async createBlock(dto: CreateInfoBlockDto) {
    const item = this.blocksRepo.create({ ...dto, sortOrder: dto.sortOrder ?? 0 });
    return this.blocksRepo.save(item);
  }

  async updateBlock(id: string, dto: UpdateInfoBlockDto) {
    const item = await this.blocksRepo.findOne({ where: { id } });
    if (!item) throw new NotFoundException('Block not found');
    Object.assign(item, dto);
    return this.blocksRepo.save(item);
  }

  async deleteBlock(id: string) {
    const item = await this.blocksRepo.findOne({ where: { id } });
    if (!item) throw new NotFoundException('Block not found');
    await this.blocksRepo.remove(item);
  }

  async reorderBlocks(tabId: string, ids: string[]) {
    const items = await this.blocksRepo.find({ where: { id: In(ids), tabId } });
    const byId = new Map(items.map((i) => [i.id, i]));
    const updates: InfoBlock[] = [];
    ids.forEach((id, idx) => {
      const it = byId.get(id);
      if (!it) return;
      it.sortOrder = (idx + 1) * 10;
      updates.push(it);
    });
    await this.blocksRepo.save(updates);
    return this.getAll();
  }
}
