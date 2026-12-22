import crypto from 'crypto';
import { Repository, LessThan } from 'typeorm';
import { AppDataSource } from '../config/database';
import { UserGroupProfile } from '../entities/UserGroupProfile';
import { Lottery } from '../entities/Lottery';
import { Logger } from '../utils/logger';
import { redisService } from './RedisService';

// ── Default titles ──

const DEFAULT_TITLES: Array<{ minLevel: number; title: string }> = [
  { minLevel: 50, title: '👑 神话' },
  { minLevel: 30, title: '💎 传说' },
  { minLevel: 20, title: '🏆 元老' },
  { minLevel: 10, title: '⭐ 达人' },
  { minLevel: 5,  title: '🌟 活跃' },
  { minLevel: 1,  title: '🌱 新手' },
];

// ── Checkin rewards ──

const CHECKIN_BASE_COINS = 10;
const CHECKIN_STREAK_BONUS = 2;
const CHECKIN_STREAK_MAX_BONUS = 50;
const CHECKIN_7DAY_BONUS = 50;
const CHECKIN_30DAY_BONUS = 200;
const CHECKIN_XP = 15;

// ── XP config ──

const XP_PER_MESSAGE_MIN = 1;
const XP_PER_MESSAGE_MAX = 3;
const XP_COOLDOWN_SECONDS = 30;

// ── Cache TTL ──

export class LevelService {
  private profileRepo: Repository<UserGroupProfile>;
  private lotteryRepo: Repository<Lottery>;
  private logger: Logger;

  constructor() {
    this.profileRepo = AppDataSource.getRepository(UserGroupProfile);
    this.lotteryRepo = AppDataSource.getRepository(Lottery);
    this.logger = new Logger('LevelService');
  }

  // ── Profile ──

  async getOrCreateProfile(userId: string, groupId: string): Promise<UserGroupProfile> {
    let profile = await this.profileRepo.findOne({ where: { userId, groupId } });
    if (!profile) {
      profile = this.profileRepo.create({ userId, groupId });
      await this.profileRepo.save(profile);
    }
    return profile;
  }

  // ── XP & Level ──

  static calculateLevel(xp: number): number {
    return Math.floor(Math.sqrt(xp / 100)) + 1;
  }

  static xpForLevel(level: number): number {
    return (level - 1) * (level - 1) * 100;
  }

  /**
   * Get title for a level, using custom titles if available.
   */
  static getTitle(level: number, customTitles?: Array<{ minLevel: number; title: string }> | null): string {
    const titles = customTitles && customTitles.length > 0
      ? [...customTitles].sort((a, b) => b.minLevel - a.minLevel)
      : DEFAULT_TITLES;
    for (const t of titles) {
      if (level >= t.minLevel) return t.title;
    }
    return '🌱 新手';
  }

  /**
   * Get default titles (for display in settings).
   */
  static getDefaultTitles(): Array<{ minLevel: number; title: string }> {
    return DEFAULT_TITLES;
  }

  /**
   * Award XP for a message. Batches XP in Redis, flushes on level-up check.
   */
  async awardMessageXP(
    userId: string,
    groupId: string,
    customTitles?: Array<{ minLevel: number; title: string }> | null
  ): Promise<{ leveledUp: boolean; newLevel: number; title: string } | null> {
    const cdKey = `xp_cd:${groupId}:${userId}`;
    const onCooldown = await redisService.exists(cdKey);
    if (onCooldown) return null;

    await redisService.set(cdKey, '1', XP_COOLDOWN_SECONDS);

    const xpGain = XP_PER_MESSAGE_MIN + Math.floor(Math.random() * (XP_PER_MESSAGE_MAX - XP_PER_MESSAGE_MIN + 1));

    // Accumulate XP in Redis, flush to DB periodically
    const xpKey = `xp_buf:${groupId}:${userId}`;
    const msgKey = `msg_buf:${groupId}:${userId}`;
    const bufferedXP = await redisService.increment(xpKey, 600);
    await redisService.increment(msgKey, 600);

    // Flush to DB every 10 XP accumulated or on first message
    if (bufferedXP >= 10 || bufferedXP === xpGain) {
      return this.flushXPBuffer(userId, groupId, customTitles);
    }

    return null;
  }

  /**
   * Flush accumulated XP from Redis to database.
   */
  async flushXPBuffer(
    userId: string,
    groupId: string,
    customTitles?: Array<{ minLevel: number; title: string }> | null
  ): Promise<{ leveledUp: boolean; newLevel: number; title: string } | null> {
    const xpKey = `xp_buf:${groupId}:${userId}`;
    const msgKey = `msg_buf:${groupId}:${userId}`;

    // Atomically drain the buffers so XP added between read and clear can't be
    // lost (the previous GET-then-DELETE had a lost-update window).
    const xpStr = await redisService.getAndDelete(xpKey);
    const msgStr = await redisService.getAndDelete(msgKey);
    const xpToAdd = xpStr ? parseInt(xpStr, 10) : 0;
    const msgsToAdd = msgStr ? parseInt(msgStr, 10) : 0;

    if (xpToAdd <= 0) return null;

    // Ensure the row exists, then increment atomically in SQL. Using a relative
    // `xp = xp + n` update (instead of read-modify-write + save()) prevents
    // concurrent flushes / checkins from clobbering each other — and crucially
    // avoids overwriting an unrelated column like coins back to a stale value.
    await this.getOrCreateProfile(userId, groupId);

    const updateResult = await this.profileRepo
      .createQueryBuilder()
      .update(UserGroupProfile)
      .set({
        xp: () => `xp + ${xpToAdd}`,
        totalMessages: () => `"totalMessages" + ${msgsToAdd}`,
      })
      .where('"userId" = :userId AND "groupId" = :groupId', { userId, groupId })
      .returning(['xp', 'level'])
      .execute();

    const row = updateResult.raw?.[0];
    if (!row) return null;

    const newXp = Number(row.xp);
    const oldLevel = Number(row.level); // level column before recompute
    const newLevel = LevelService.calculateLevel(newXp);

    if (newLevel !== oldLevel) {
      await this.profileRepo
        .createQueryBuilder()
        .update(UserGroupProfile)
        .set({ level: newLevel })
        .where('"userId" = :userId AND "groupId" = :groupId', { userId, groupId })
        .execute();
    }

    if (newLevel > oldLevel) {
      return {
        leveledUp: true,
        newLevel,
        title: LevelService.getTitle(newLevel, customTitles),
      };
    }
    return null;
  }

  // ── Checkin ──

  async checkin(
    userId: string,
    groupId: string,
    customTitles?: Array<{ minLevel: number; title: string }> | null
  ): Promise<{
    success: boolean;
    alreadyChecked?: boolean;
    coins: number;
    streak: number;
    bonusCoins: number;
    xp: number;
    totalCoins: number;
    leveledUp: boolean;
    newLevel: number;
    title: string;
  }> {
    await this.getOrCreateProfile(userId, groupId);
    const today = this.getTodayStr();
    const yesterday = this.getDateStr(-1);

    // Lock the profile row for the whole check-in so the streak read, the once-
    // per-day guard and the xp/coins writes stay consistent. Concurrent message
    // XP flushes (relative `xp = xp + n` updates) serialize against this lock,
    // so neither side loses the other's increment.
    return AppDataSource.transaction(async (manager) => {
      const repo = manager.getRepository(UserGroupProfile);
      const profile = await repo.findOne({
        where: { userId, groupId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!profile || profile.lastCheckinDate === today) {
        const lvl = profile?.level ?? 1;
        return {
          success: false,
          alreadyChecked: !!profile,
          coins: 0,
          streak: profile?.checkinStreak ?? 0,
          bonusCoins: 0,
          xp: 0,
          totalCoins: profile?.coins ?? 0,
          leveledUp: false,
          newLevel: lvl,
          title: LevelService.getTitle(lvl, customTitles),
        };
      }

      const oldLevel = profile.level;
      profile.checkinStreak = profile.lastCheckinDate === yesterday ? profile.checkinStreak + 1 : 1;
      profile.lastCheckinDate = today;

      let coins = CHECKIN_BASE_COINS;
      let bonusCoins = 0;

      const streakBonus = Math.min(profile.checkinStreak * CHECKIN_STREAK_BONUS, CHECKIN_STREAK_MAX_BONUS);
      coins += streakBonus;

      if (profile.checkinStreak === 7) bonusCoins += CHECKIN_7DAY_BONUS;
      if (profile.checkinStreak > 0 && profile.checkinStreak % 30 === 0) bonusCoins += CHECKIN_30DAY_BONUS;

      profile.coins += coins + bonusCoins;
      profile.xp += CHECKIN_XP;
      profile.level = LevelService.calculateLevel(profile.xp);

      await repo.save(profile);

      return {
        success: true,
        coins,
        streak: profile.checkinStreak,
        bonusCoins,
        xp: CHECKIN_XP,
        totalCoins: profile.coins,
        leveledUp: profile.level > oldLevel,
        newLevel: profile.level,
        title: LevelService.getTitle(profile.level, customTitles),
      };
    });
  }

  // ── Leaderboard ──

  async getLeaderboard(groupId: string, limit: number = 10): Promise<UserGroupProfile[]> {
    return this.profileRepo.find({
      where: { groupId, isActive: true },
      order: { xp: 'DESC' },
      take: limit,
    });
  }

  async getCoinsLeaderboard(groupId: string, limit: number = 10): Promise<UserGroupProfile[]> {
    return this.profileRepo.find({
      where: { groupId, isActive: true },
      order: { coins: 'DESC' },
      take: limit,
    });
  }

  async getRank(userId: string, groupId: string): Promise<number> {
    const profile = await this.profileRepo.findOne({ where: { userId, groupId } });
    if (!profile) return 0;

    const count = await this.profileRepo
      .createQueryBuilder('p')
      .where('p."groupId" = :groupId AND p."isActive" = true AND p.xp > :xp', { groupId, xp: profile.xp })
      .getCount();

    return count + 1;
  }

  async getCoinsRank(userId: string, groupId: string): Promise<number> {
    const profile = await this.profileRepo.findOne({ where: { userId, groupId } });
    if (!profile) return 0;

    const count = await this.profileRepo
      .createQueryBuilder('p')
      .where('p."groupId" = :groupId AND p."isActive" = true AND p.coins > :coins', { groupId, coins: profile.coins })
      .getCount();

    return count + 1;
  }

  /**
   * Mark a member's profile inactive when they leave/are kicked/banned so they
   * drop out of leaderboards. Idempotent; only affects existing rows, and
   * leaves the recorded departure time of already inactive ones alone.
   */
  async markInactive(userId: string, groupId: string): Promise<void> {
    await this.profileRepo
      .createQueryBuilder()
      .update(UserGroupProfile)
      .set({ isActive: false, leftAt: () => 'NOW()' })
      .where('"userId" = :userId AND "groupId" = :groupId AND "isActive" = true', { userId, groupId })
      .execute();
  }

  /** Re-activate an existing profile when a former member rejoins. */
  async reactivateProfile(userId: string, groupId: string): Promise<void> {
    await this.profileRepo
      .createQueryBuilder()
      .update(UserGroupProfile)
      .set({ isActive: true, leftAt: null })
      .where('"userId" = :userId AND "groupId" = :groupId', { userId, groupId })
      .execute();
  }

  // ── Coins ──

  async addCoins(userId: string, groupId: string, amount: number): Promise<number> {
    const amt = Math.max(0, Math.trunc(Number(amount) || 0));
    await this.getOrCreateProfile(userId, groupId);
    if (amt > 0) {
      // Atomic increment to avoid lost updates under concurrency
      await this.profileRepo
        .createQueryBuilder()
        .update(UserGroupProfile)
        .set({ coins: () => `coins + ${amt}` })
        .where('"userId" = :userId AND "groupId" = :groupId', { userId, groupId })
        .execute();
    }
    const profile = await this.profileRepo.findOne({ where: { userId, groupId } });
    return profile?.coins ?? 0;
  }

  async deductCoins(userId: string, groupId: string, amount: number): Promise<boolean> {
    const amt = Math.max(0, Math.trunc(Number(amount) || 0));
    if (amt === 0) return true;
    await this.getOrCreateProfile(userId, groupId);
    // Atomic conditional deduction: only succeeds if balance is sufficient
    const res = await this.profileRepo
      .createQueryBuilder()
      .update(UserGroupProfile)
      .set({ coins: () => `coins - ${amt}` })
      .where('"userId" = :userId AND "groupId" = :groupId AND coins >= :amt', { userId, groupId, amt })
      .execute();
    return (res.affected ?? 0) > 0;
  }

  // ── Lottery ──

  async createLottery(groupId: string, createdBy: string, prize: string, winnerCount: number, durationMinutes: number, minLevel: number, costCoins: number): Promise<Lottery> {
    const endsAt = new Date(Date.now() + durationMinutes * 60 * 1000);
    const lottery = this.lotteryRepo.create({ groupId, createdBy, prize, winnerCount, minLevel, costCoins, endsAt, participants: [], status: 'active' });
    await this.lotteryRepo.save(lottery);
    return lottery;
  }

  async getActiveLotteries(groupId: string): Promise<Lottery[]> {
    return this.lotteryRepo.find({ where: { groupId, status: 'active' }, order: { createdAt: 'DESC' } });
  }

  async getLottery(id: number): Promise<Lottery | null> {
    return this.lotteryRepo.findOne({ where: { id } });
  }

  async saveLottery(lottery: Lottery): Promise<void> {
    await this.lotteryRepo.save(lottery);
  }

  async joinLottery(lotteryId: number, userId: string, groupId: string): Promise<{ success: true } | { success: false; reason: string }> {
    // Ensure the participant has a profile row before locking the lottery row
    await this.getOrCreateProfile(userId, groupId);

    // Lock the lottery row for the duration of the join so the participant set
    // and coin deduction stay consistent (prevents double-join / double-charge).
    return AppDataSource.transaction(async (manager) => {
      const lotteryRepo = manager.getRepository(Lottery);
      const profileRepo = manager.getRepository(UserGroupProfile);

      const lottery = await lotteryRepo.findOne({
        where: { id: lotteryId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lottery || lottery.status !== 'active') return { success: false, reason: '抽奖不存在或已结束' };
      if (lottery.groupId !== groupId) return { success: false, reason: '抽奖不属于本群' };
      if (new Date() > lottery.endsAt) return { success: false, reason: '抽奖已过期' };
      if (lottery.participants.includes(userId)) return { success: false, reason: '您已参与过' };

      if (lottery.minLevel > 0) {
        const profile = await profileRepo.findOne({ where: { userId, groupId } });
        const level = profile?.level ?? 1;
        if (level < lottery.minLevel) return { success: false, reason: `需要等级 ${lottery.minLevel}，您当前等级 ${level}` };
      }
      if (lottery.costCoins > 0) {
        const amt = Math.trunc(Number(lottery.costCoins) || 0);
        const res = await profileRepo
          .createQueryBuilder()
          .update(UserGroupProfile)
          .set({ coins: () => `coins - ${amt}` })
          .where('"userId" = :userId AND "groupId" = :groupId AND coins >= :amt', { userId, groupId, amt })
          .execute();
        if ((res.affected ?? 0) === 0) return { success: false, reason: `需要 ${lottery.costCoins} 积分，余额不足` };
      }

      lottery.participants.push(userId);
      await lotteryRepo.save(lottery);
      return { success: true };
    });
  }

  async drawLottery(lotteryId: number): Promise<{ success: boolean; winners?: string[]; lottery?: Lottery; reason?: string }> {
    // Atomically claim the draw (active → drawn) inside a transaction so two
    // concurrent draws cannot both select winners.
    return AppDataSource.transaction(async (manager) => {
      const lotteryRepo = manager.getRepository(Lottery);

      const claim = await lotteryRepo
        .createQueryBuilder()
        .update(Lottery)
        .set({ status: 'drawn' })
        .where('id = :id AND status = :status', { id: lotteryId, status: 'active' })
        .execute();

      if ((claim.affected ?? 0) === 0) {
        const existing = await lotteryRepo.findOne({ where: { id: lotteryId } });
        return { success: false, reason: existing ? '抽奖已结束' : '抽奖不存在' };
      }

      const lottery = await lotteryRepo.findOne({ where: { id: lotteryId } });
      if (!lottery) return { success: false, reason: '抽奖不存在' };

      if (lottery.participants.length === 0) {
        lottery.status = 'cancelled';
        lottery.winners = null;
        await lotteryRepo.save(lottery);
        return { success: false, reason: '无人参与，抽奖已取消' };
      }

      const shuffled = [...lottery.participants];
      // Fisher-Yates shuffle with cryptographically secure randomness
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      const winners = shuffled.slice(0, Math.min(lottery.winnerCount, shuffled.length));

      lottery.winners = winners;
      await lotteryRepo.save(lottery);
      return { success: true, winners, lottery };
    });
  }

  async cancelLottery(lotteryId: number, userId: string): Promise<{ success: boolean; reason?: string }> {
    const lottery = await this.getLottery(lotteryId);
    if (!lottery || lottery.status !== 'active') return { success: false, reason: '抽奖不存在或已结束' };
    if (lottery.createdBy !== userId) return { success: false, reason: '只有创建者可以取消' };
    return this.adminCancelLottery(lotteryId);
  }

  /**
   * Cancel a lottery without the creator check (admin panel). Atomically claims
   * the cancel (active → cancelled) and refunds all participants in a single
   * transaction, so it runs exactly once and refunds are all-or-nothing even
   * under concurrent cancel requests.
   */
  async adminCancelLottery(lotteryId: number): Promise<{ success: boolean; reason?: string }> {
    const lottery = await this.getLottery(lotteryId);
    if (!lottery || lottery.status !== 'active') return { success: false, reason: '抽奖不存在或已结束' };

    return AppDataSource.transaction(async (manager) => {
      const lotteryRepo = manager.getRepository(Lottery);
      const profileRepo = manager.getRepository(UserGroupProfile);

      const claim = await lotteryRepo
        .createQueryBuilder()
        .update(Lottery)
        .set({ status: 'cancelled' })
        .where('id = :id AND status = :status', { id: lotteryId, status: 'active' })
        .execute();
      if ((claim.affected ?? 0) === 0) return { success: false, reason: '抽奖已结束' };

      const amt = Math.trunc(Number(lottery.costCoins) || 0);
      if (amt > 0 && lottery.participants.length > 0) {
        for (const pid of lottery.participants) {
          await profileRepo
            .createQueryBuilder()
            .update(UserGroupProfile)
            .set({ coins: () => `coins + ${amt}` })
            .where('"userId" = :userId AND "groupId" = :groupId', { userId: pid, groupId: lottery.groupId })
            .execute();
        }
      }
      return { success: true };
    });
  }

  async processExpiredLotteries(): Promise<Lottery[]> {
    // Best-effort lock so multiple instances/ticks don't iterate concurrently.
    // drawLottery() is already atomic, so this only avoids duplicate work.
    const locked = await redisService.acquireLock('lock:process_expired_lotteries', 25);
    if (!locked) return [];

    const expired = await this.lotteryRepo.find({ where: { status: 'active', endsAt: LessThan(new Date()) } });
    const drawn: Lottery[] = [];
    for (const lottery of expired) {
      const result = await this.drawLottery(lottery.id);
      if (result.success && result.lottery) drawn.push(result.lottery);
    }
    return drawn;
  }

  // ── Utils ──

  private getTodayStr(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private getDateStr(offsetDays: number): string {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return d.toISOString().slice(0, 10);
  }
}
