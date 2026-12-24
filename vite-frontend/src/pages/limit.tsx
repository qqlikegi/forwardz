import { useState, useEffect, useMemo } from "react";
import { Card, CardBody, CardHeader } from "@heroui/card";
import { Button } from "@heroui/button";
import { NumberInput, isValidNumber } from "@/components/number-input";
import { Select, SelectItem } from "@heroui/select";
import { Modal, ModalContent, ModalHeader, ModalBody, ModalFooter } from "@heroui/modal";
import { Chip } from "@heroui/chip";
import { Spinner } from "@heroui/spinner";
import toast from "react-hot-toast";

import {
  getSpeedLimitList,
  getSpeedLimitUsers,
  saveTunnelSpeedLimits,
} from "@/api";
import type { SpeedLimitUserOption, TunnelSpeedCard } from "@/types";

const BJ_OFFSET_MS = 8 * 3600 * 1000;
const HOURS_24 = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
const MINUTES_60 = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0"));

/** UTC ms -> 北京时间 YYYY-MM-DD 与 HH:mm（不依赖浏览器本地时区） */
function utcMsToBeijingParts(ms: number): { date: string; time: string } {
  if (!ms || ms <= 0) return { date: "", time: "23:59" };
  const d = new Date(ms + BJ_OFFSET_MS);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return { date: `${yyyy}-${mm}-${dd}`, time: `${hh}:${mi}` };
}

/** 北京时间 YYYY-MM-DD + HH:mm -> UTC ms（日期留空返回 0 表示永久） */
function beijingPartsToUtcMs(dateStr: string, timeStr: string): number {
  const d = dateStr.trim();
  if (!d) return 0;
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!dm) return -1;
  const t = (timeStr || "23:59").trim();
  const tm = /^(\d{2}):(\d{2})$/.exec(t);
  if (!tm) return -1;
  const year = Number(dm[1]);
  const month = Number(dm[2]);
  const day = Number(dm[3]);
  const hour = Number(tm[1]);
  const minute = Number(tm[2]);
  return Date.UTC(year, month - 1, day, hour, minute, 0, 0) - BJ_OFFSET_MS;
}

function todayBeijingDate(): string {
  return utcMsToBeijingParts(Date.now()).date;
}

function formatBeijingExpire(ms: number): string {
  if (!ms || ms <= 0) return "永久";
  const { date, time } = utcMsToBeijingParts(ms);
  return `${date.replace(/-/g, "/")} ${time}`;
}

interface DraftRuleRow {
  userId: number;
  userName: string;
  roleId: number;
  userGlobalSpeed: number; // 0 表示不限速（管理员恒为 0）
  speed: number;
  expireDate: string; // "" 表示永久，否则为北京时间 YYYY-MM-DD
  expireTime: string; // HH:mm，默认 23:59
}

export default function LimitPage() {
  const [loading, setLoading] = useState(true);
  const [cards, setCards] = useState<TunnelSpeedCard[]>([]);
  const [allUsers, setAllUsers] = useState<SpeedLimitUserOption[]>([]);
  const [filterMode, setFilterMode] = useState<"all" | "limited">("all");

  // 编辑模态框状态
  const [modalOpen, setModalOpen] = useState(false);
  const [editingCard, setEditingCard] = useState<TunnelSpeedCard | null>(null);
  const [draftRules, setDraftRules] = useState<DraftRuleRow[]>([]);
  const [selectedAddUserId, setSelectedAddUserId] = useState<string>("");
  const [submitLoading, setSubmitLoading] = useState(false);

  useEffect(() => {
    loadData();
  }, []);

  const loadData = async () => {
    setLoading(true);
    try {
      const [cardsRes, usersRes] = await Promise.all([
        getSpeedLimitList(),
        getSpeedLimitUsers(),
      ]);
      if (cardsRes.code === 0) {
        setCards(Array.isArray(cardsRes.data) ? cardsRes.data : []);
      } else {
        toast.error(cardsRes.msg || "获取隧道限速列表失败");
      }
      if (usersRes.code === 0) {
        setAllUsers(Array.isArray(usersRes.data) ? usersRes.data : []);
      } else {
        toast.error(usersRes.msg || "获取用户列表失败");
      }
    } catch (error) {
      console.error("加载限速数据失败:", error);
      toast.error("加载限速数据失败");
    } finally {
      setLoading(false);
    }
  };

  const userMap = useMemo(() => {
    const map = new Map<number, SpeedLimitUserOption>();
    for (const u of allUsers) map.set(u.id, u);
    return map;
  }, [allUsers]);

  const limitedCount = useMemo(
    () => cards.filter((c) => c.rules.length > 0).length,
    [cards],
  );

  const visibleCards = useMemo(() => {
    if (filterMode === "limited") {
      return cards.filter((c) => c.rules.length > 0);
    }
    return cards;
  }, [cards, filterMode]);

  const availableUsersToAdd = useMemo(() => {
    const chosen = new Set(draftRules.map((r) => r.userId));
    return allUsers.filter((u) => !chosen.has(u.id));
  }, [allUsers, draftRules]);

  const handleEdit = (card: TunnelSpeedCard) => {
    setEditingCard(card);
    setDraftRules(
      card.rules.map((r) => {
        const bj = utcMsToBeijingParts(r.expireTime);
        const u = userMap.get(r.userId);
        const globalCap = u ? (u.roleId !== 0 && u.speedLimit > 0 ? u.speedLimit : 0) : r.userGlobalSpeed;
        return {
          userId: r.userId,
          userName: r.userName,
          roleId: r.roleId,
          userGlobalSpeed: globalCap,
          speed: r.speed,
          expireDate: bj.date,
          expireTime: bj.time,
        };
      }),
    );
    setSelectedAddUserId("");
    setModalOpen(true);
  };

  const handleAddUserRow = () => {
    const uid = Number(selectedAddUserId);
    if (!uid) return;
    const u = userMap.get(uid);
    if (!u) return;
    if (draftRules.some((r) => r.userId === uid)) return;
    const globalCap = u.roleId !== 0 && u.speedLimit > 0 ? u.speedLimit : 0;
    const defaultSpeed = globalCap > 0 ? Math.min(globalCap, 100) : 100;
    setDraftRules((prev) => [
      ...prev,
      {
        userId: u.id,
        userName: u.user,
        roleId: u.roleId,
        userGlobalSpeed: globalCap,
        speed: defaultSpeed,
        expireDate: "",
        expireTime: "23:59",
      },
    ]);
    setSelectedAddUserId("");
  };

  const handleRemoveUserRow = (userId: number) => {
    setDraftRules((prev) => prev.filter((r) => r.userId !== userId));
  };

  const updateDraftRow = (userId: number, patch: Partial<DraftRuleRow>) => {
    setDraftRules((prev) =>
      prev.map((r) => (r.userId === userId ? { ...r, ...patch } : r)),
    );
  };

  const hasInvalidDraft = useMemo(() => {
    const now = Date.now();
    for (const r of draftRules) {
      if (!isValidNumber(r.speed, 1, 100000) || !Number.isInteger(r.speed)) {
        return true;
      }
      if (r.expireDate.trim()) {
        const ms = beijingPartsToUtcMs(r.expireDate, r.expireTime);
        if (ms <= now) return true;
      }
    }
    return false;
  }, [draftRules]);

  const handleSubmit = async () => {
    if (!editingCard) return;
    const now = Date.now();
    const payloadRules: Array<{ userId: number; speed: number; expireTime: number }> = [];

    for (const r of draftRules) {
      if (!isValidNumber(r.speed, 1, 100000) || !Number.isInteger(r.speed)) {
        toast.error(`用户 ${r.userName} 的限速值必须为 1–100000 之间的整数（Mbps）`);
        return;
      }
      let expireTime = 0;
      if (r.expireDate.trim()) {
        expireTime = beijingPartsToUtcMs(r.expireDate, r.expireTime);
        if (expireTime <= 0) {
          toast.error(`用户 ${r.userName} 的取消时间格式不正确`);
          return;
        }
        if (expireTime <= now) {
          toast.error(`用户 ${r.userName} 的取消时间必须晚于当前北京时间`);
          return;
        }
      }
      payloadRules.push({
        userId: r.userId,
        speed: r.speed,
        expireTime,
      });
    }

    setSubmitLoading(true);
    try {
      const res = await saveTunnelSpeedLimits({
        tunnelId: editingCard.tunnelId,
        rules: payloadRules,
      });
      if (res.code === 0) {
        toast.success("限速配置已保存并同步");
        setModalOpen(false);
        await loadData();
      } else {
        toast.error(res.msg || "保存失败");
      }
    } catch (error) {
      console.error("保存隧道限速失败:", error);
      toast.error("保存隧道限速失败");
    } finally {
      setSubmitLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="flex items-center gap-3">
          <Spinner size="sm" />
          <span className="text-default-600">正在加载...</span>
        </div>
      </div>
    );
  }

  const bjToday = todayBeijingDate();

  return (
    <div className="px-3 lg:px-6 py-3 lg:py-4 space-y-4">
      {/* 紧凑工作栏：按隧道自动生成的限速卡片统计 */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="fz-segment flex-shrink-0" role="group" aria-label="隧道限速筛选">
          <button
            type="button"
            data-active={filterMode === "all" ? "true" : "false"}
            className="whitespace-nowrap"
            onClick={() => setFilterMode("all")}
          >
            全部隧道 {cards.length}
          </button>
          <button
            type="button"
            data-active={filterMode === "limited" ? "true" : "false"}
            className="whitespace-nowrap"
            onClick={() => setFilterMode("limited")}
          >
            已限速 {limitedCount}
          </button>
        </div>
      </div>

      {/* 每条隧道 1 张限速卡片 */}
      {visibleCards.length > 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {visibleCards.map((card) => (
            <Card key={card.tunnelId} className="fz-card">
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2 w-full min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <h3 className="font-semibold text-foreground text-sm truncate">
                      {card.tunnelName}
                    </h3>
                    {card.tunnelStatus !== 1 && (
                      <Chip size="sm" variant="flat" color="danger" className="text-[11px] h-5">
                        已禁用
                      </Chip>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <Chip size="sm" variant="flat" color="default" className="text-[11px] h-5">
                      {card.tunnelType === 1 ? "端口转发" : "隧道转发"}
                    </Chip>
                    {card.rules.length > 0 && (
                      <Chip size="sm" variant="flat" color="primary" className="text-[11px] h-5">
                        {card.rules.length} 人
                      </Chip>
                    )}
                  </div>
                </div>
              </CardHeader>

              <CardBody className="pt-0 pb-3 flex flex-col justify-between gap-3">
                {card.rules.length > 0 ? (
                  <div className="space-y-1.5">
                    {card.rules.map((r) => (
                      <div
                        key={r.userId}
                        className="fz-cell px-2.5 py-2 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-xs font-medium text-foreground truncate">
                              {r.userName}
                            </span>
                            {r.roleId === 0 && (
                              <Chip
                                size="sm"
                                variant="flat"
                                color="secondary"
                                className="text-[10px] h-4 px-1"
                              >
                                管理员
                              </Chip>
                            )}
                          </div>
                          <div className="text-[11px] text-default-500 mt-0.5 truncate">
                            {r.expireTime > 0 ? (
                              <span className="text-warning-600 dark:text-warning-400">
                                北京时间 {formatBeijingExpire(r.expireTime)} 取消
                              </span>
                            ) : (
                              <span>永久（跟随用户到期日）</span>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-col items-end flex-shrink-0">
                          <Chip
                            color={r.cappedByGlobal ? "warning" : "primary"}
                            variant="flat"
                            size="sm"
                            className="text-xs h-5 font-mono"
                          >
                            {r.speed} Mbps
                          </Chip>
                          {r.cappedByGlobal && (
                            <span className="text-[10px] text-warning-600 dark:text-warning-400 mt-0.5">
                              实效 {r.effectiveSpeed}M（全局上限）
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="fz-cell px-3 py-4 text-center text-xs text-default-400">
                    暂未设置单隧道限速（默认按用户全局上限生效）
                  </div>
                )}

                <Button
                  size="sm"
                  variant="flat"
                  color="primary"
                  onPress={() => handleEdit(card)}
                  className="w-full"
                  startContent={
                    <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 20 20">
                      <path d="M13.586 3.586a2 2 0 112.828 2.828l-.793.793-2.828-2.828.793-.793zM11.379 5.793L3 14.172V17h2.828l8.38-8.379-2.83-2.828z" />
                    </svg>
                  }
                >
                  编辑
                </Button>
              </CardBody>
            </Card>
          ))}
        </div>
      ) : (
        <Card className="fz-card">
          <CardBody className="text-center py-14">
            <div className="flex flex-col items-center gap-3">
              <div
                className="w-14 h-14 bg-default-100 flex items-center justify-center"
                style={{ borderRadius: "var(--fz-r-card)" }}
              >
                <svg
                  className="w-7 h-7 text-default-400"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.5}
                    d="M12 6v6l4 2m6-6a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
              </div>
              <div>
                <h3 className="text-base font-semibold text-foreground">
                  {cards.length === 0 ? "暂无隧道" : "暂无已设置单隧道限速的隧道"}
                </h3>
                <p className="text-default-500 text-xs mt-1">
                  {cards.length === 0
                    ? "请先在「隧道」中创建隧道，创建后此处会自动生成对应的限速卡片"
                    : "切换到「全部隧道」可为任意隧道配置用户限速"}
                </p>
              </div>
            </div>
          </CardBody>
        </Card>
      )}

      {/* 编辑单条隧道限速模态框 */}
      <Modal
        isOpen={modalOpen}
        onOpenChange={setModalOpen}
        size="2xl"
        scrollBehavior="outside"
        backdrop="blur"
        placement="center"
      >
        <ModalContent>
          {(onClose) => (
            <>
              <ModalHeader className="flex flex-col gap-1 pb-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-lg font-bold">
                    编辑隧道限速 - {editingCard?.tunnelName}
                  </h2>
                  {editingCard && (
                    <Chip size="sm" variant="flat" color="default" className="text-xs">
                      {editingCard.tunnelType === 1 ? "端口转发" : "隧道转发"}
                    </Chip>
                  )}
                </div>
                <p className="text-xs font-normal text-default-500">
                  按 1 Mbps 整数配置；普通用户不超过用户全局上限，管理员添加后生效。
                </p>
              </ModalHeader>

              <ModalBody className="space-y-4">
                {/* 添加用户限速（大号粗体标题 + 与按钮等高对齐） */}
                <div className="space-y-2">
                  <h3 className="text-base font-bold text-foreground">添加用户限速</h3>
                  <div className="flex items-center gap-2">
                    <Select
                      aria-label="点击选择用户"
                      placeholder={
                        availableUsersToAdd.length > 0
                          ? "点击选择用户"
                          : "全部用户均已添加"
                      }
                      selectedKeys={selectedAddUserId ? [selectedAddUserId] : []}
                      onSelectionChange={(keys) => {
                        const k = Array.from(keys)[0] as string;
                        setSelectedAddUserId(k || "");
                      }}
                      variant="bordered"
                      size="md"
                      isDisabled={availableUsersToAdd.length === 0}
                      className="flex-1 min-w-0"
                      classNames={{
                        trigger: "h-10 min-h-10 shadow-none rounded-[var(--fz-r-input)]",
                        value: "text-sm",
                      }}
                    >
                      {availableUsersToAdd.map((u) => {
                        const suffix =
                          u.roleId === 0
                            ? "管理员 · 默认不限"
                            : u.speedLimit > 0
                              ? `全局上限 ${u.speedLimit} Mbps`
                              : "全局不限";
                        return (
                          <SelectItem key={String(u.id)} textValue={`${u.user} (${suffix})`}>
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-sm">{u.user}</span>
                              <span className="text-xs text-default-500">{suffix}</span>
                            </div>
                          </SelectItem>
                        );
                      })}
                    </Select>
                    <Button
                      color="primary"
                      size="md"
                      onPress={handleAddUserRow}
                      isDisabled={!selectedAddUserId}
                      className="h-10 px-5 flex-shrink-0 font-medium"
                    >
                      添加
                    </Button>
                  </div>
                </div>

                {/* 已配置的用户限速列表 */}
                {draftRules.length === 0 ? (
                  <div className="fz-cell py-8 px-4 text-center text-xs text-default-500">
                    当前隧道暂未指定用户限速；点击上方下拉框可添加任意用户（含管理员），直接保存将清空本隧道单隧道限速。
                  </div>
                ) : (
                  <div className="space-y-3">
                    {draftRules.map((row) => {
                      const speedValid =
                        isValidNumber(row.speed, 1, 100000) && Number.isInteger(row.speed);
                      const effSpeed =
                        speedValid && row.userGlobalSpeed > 0
                          ? Math.min(row.speed, row.userGlobalSpeed)
                          : speedValid
                            ? row.speed
                            : 0;
                      const isCapped =
                        speedValid && row.userGlobalSpeed > 0 && row.speed > row.userGlobalSpeed;
                      const expMs = row.expireDate.trim()
                        ? beijingPartsToUtcMs(row.expireDate, row.expireTime)
                        : 0;
                      const expPast = row.expireDate.trim() !== "" && expMs <= Date.now();
                      const [expHour = "23", expMinute = "59"] = (row.expireTime || "23:59").split(":");

                      return (
                        <div key={row.userId} className="fz-cell p-3.5 space-y-3">
                          {/* 用户头行 */}
                          <div className="flex items-center justify-between gap-2 flex-wrap pb-2 border-b border-divider/60">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-sm font-semibold text-foreground truncate">
                                {row.userName}
                              </span>
                              {row.roleId === 0 ? (
                                <Chip size="sm" variant="flat" color="secondary" className="text-[11px] h-5">
                                  管理员
                                </Chip>
                              ) : (
                                <span className="text-xs text-default-500">
                                  {row.userGlobalSpeed > 0
                                    ? `全局上限 ${row.userGlobalSpeed} Mbps`
                                    : "全局不限"}
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-2">
                              {speedValid && (
                                <Chip
                                  size="sm"
                                  variant="flat"
                                  color={isCapped ? "warning" : "success"}
                                  className="text-[11px] h-5 font-mono"
                                >
                                  {isCapped
                                    ? `实效 ${effSpeed} Mbps（受全局上限）`
                                    : `实效 ${effSpeed} Mbps`}
                                </Chip>
                              )}
                              <Button
                                size="sm"
                                variant="light"
                                color="danger"
                                onPress={() => handleRemoveUserRow(row.userId)}
                                className="h-6 min-w-0 px-2 text-xs"
                              >
                                移除
                              </Button>
                            </div>
                          </div>

                          {/* 速度 + 北京时间到期设置（统一外置标题与 40px 等高基线） */}
                          <div className="flex flex-col sm:flex-row sm:items-start gap-3">
                            <div className="w-full sm:w-[152px] flex-shrink-0">
                              <div className="h-5 mb-1.5 flex items-center">
                                <span className="text-xs font-medium text-default-600">
                                  最大速度（整数）
                                </span>
                              </div>
                              <NumberInput
                                aria-label={`${row.userName} 最大速度`}
                                placeholder="例如 50"
                                value={row.speed}
                                onValueChange={(val) =>
                                  updateDraftRow(row.userId, { speed: val })
                                }
                                min={1}
                                max={100000}
                                variant="bordered"
                                size="md"
                                classNames={{
                                  inputWrapper:
                                    "h-10 min-h-10 shadow-none rounded-[var(--fz-r-input)]",
                                  input: "text-sm font-mono",
                                }}
                                endContent={
                                  <span className="text-default-400 text-xs flex-shrink-0">
                                    Mbps
                                  </span>
                                }
                              />
                            </div>

                            <div className="flex-1 min-w-0">
                              <div className="h-5 mb-1.5 flex items-center justify-between gap-2">
                                <span className="text-xs font-medium text-default-600">
                                  自动取消时间（北京时间）
                                </span>
                                {row.expireDate && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateDraftRow(row.userId, {
                                        expireDate: "",
                                        expireTime: "23:59",
                                      })
                                    }
                                    className="text-xs text-primary hover:underline flex-shrink-0"
                                  >
                                    设为永久
                                  </button>
                                )}
                              </div>
                              <div className="flex items-center gap-2">
                                <input
                                  type="date"
                                  min={bjToday}
                                  value={row.expireDate}
                                  onChange={(e) =>
                                    updateDraftRow(row.userId, {
                                      expireDate: e.target.value,
                                      expireTime: row.expireTime || "23:59",
                                    })
                                  }
                                  className="fz-native-input flex-1 min-w-0 h-10 px-2.5 text-sm font-mono text-foreground outline-none"
                                  aria-label={`${row.userName} 北京时间到期日期`}
                                />
                                <div
                                  className={`fz-native-input h-10 px-2 inline-flex items-center gap-1 flex-shrink-0 ${
                                    !row.expireDate ? "opacity-45 pointer-events-none" : ""
                                  }`}
                                >
                                  <select
                                    value={expHour}
                                    disabled={!row.expireDate}
                                    onChange={(e) =>
                                      updateDraftRow(row.userId, {
                                        expireTime: `${e.target.value}:${expMinute}`,
                                      })
                                    }
                                    className="bg-transparent text-sm font-mono text-foreground outline-none cursor-pointer"
                                    aria-label={`${row.userName} 北京时间小时`}
                                  >
                                    {HOURS_24.map((h) => (
                                      <option
                                        key={h}
                                        value={h}
                                        className="bg-content1 text-foreground"
                                      >
                                        {h}时
                                      </option>
                                    ))}
                                  </select>
                                  <span className="text-default-400 text-xs select-none">:</span>
                                  <select
                                    value={expMinute}
                                    disabled={!row.expireDate}
                                    onChange={(e) =>
                                      updateDraftRow(row.userId, {
                                        expireTime: `${expHour}:${e.target.value}`,
                                      })
                                    }
                                    className="bg-transparent text-sm font-mono text-foreground outline-none cursor-pointer"
                                    aria-label={`${row.userName} 北京时间分钟`}
                                  >
                                    {MINUTES_60.map((m) => (
                                      <option
                                        key={m}
                                        value={m}
                                        className="bg-content1 text-foreground"
                                      >
                                        {m}分
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              </div>
                              <p
                                className={`text-[11px] mt-1.5 leading-snug ${
                                  expPast ? "text-danger" : "text-default-400"
                                }`}
                              >
                                {expPast
                                  ? "所选北京时间已过期，请选择晚于当前的时间或点「设为永久」"
                                  : row.expireDate
                                    ? `将于北京时间 ${row.expireDate.replace(/-/g, "/")} ${expHour}:${expMinute} 到期后自动移除`
                                    : "留空为永久生效（跟随用户到期日）"}
                              </p>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </ModalBody>

              <ModalFooter>
                <Button variant="light" onPress={onClose}>
                  取消
                </Button>
                <Button
                  color="primary"
                  onPress={handleSubmit}
                  isLoading={submitLoading}
                  isDisabled={hasInvalidDraft}
                >
                  保存
                </Button>
              </ModalFooter>
            </>
          )}
        </ModalContent>
      </Modal>
    </div>
  );
}
