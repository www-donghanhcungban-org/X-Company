// Nút chuyển trạng thái của một việc, dùng chung cho trang chi tiết và bảng công việc (server component; client duy nhất là ApiForm).
// `actions` lấy từ `availableActions` (lib/work/tasks.ts); API kiểm lại quyền và phiên bản.
import { t } from "@/lib/i18n";
import type { TaskAction } from "@/lib/work/tasks";
import { ApiForm, type ApiFormProps } from "./api-form";

export const ACTION: Record<TaskAction, string> = {
  start: t("tasks.action.start"),
  submit: t("tasks.action.submit"),
  block: t("tasks.action.block"),
  unblock: t("tasks.action.unblock"),
  accept: t("tasks.action.accept"),
  return: t("tasks.action.return"),
  reopen: t("tasks.action.reopen"),
  cancel: t("tasks.action.cancel"),
};
const reasonLabel = t("projects.reason");
/** Thao tác cần xác nhận: nêu việc, hậu quả; chặn/trả lại/mở lại/huỷ bắt buộc có lý do (W1–W5). */
const CONFIRM: Partial<Record<TaskAction, NonNullable<ApiFormProps["confirm"]>>> = {
  block: {
    title: t("tasks.confirm.blockTitle"),
    consequence: t("tasks.confirm.blockConsequence"),
    confirmLabel: t("tasks.confirm.blockButton"),
    reasonLabel,
    reasonField: "reason",
  },
  accept: {
    title: t("tasks.confirm.acceptTitle"),
    consequence: t("tasks.confirm.acceptConsequence"),
    confirmLabel: t("tasks.confirm.acceptButton"),
  },
  return: {
    title: t("tasks.confirm.returnTitle"),
    consequence: t("tasks.confirm.returnConsequence"),
    confirmLabel: t("tasks.confirm.returnButton"),
    reasonLabel,
    reasonField: "reason",
  },
  reopen: {
    title: t("tasks.confirm.reopenTitle"),
    consequence: t("tasks.confirm.reopenConsequence"),
    confirmLabel: t("tasks.confirm.reopenButton"),
    reasonLabel,
    reasonField: "reason",
  },
  cancel: {
    title: t("tasks.confirm.cancelTitle"),
    consequence: t("tasks.confirm.cancelConsequence"),
    confirmLabel: t("tasks.confirm.cancelButton"),
    cancelLabel: t("tasks.confirm.cancelKeep"),
    reasonLabel,
    reasonField: "reason",
  },
};

export function TaskActionForms({
  id,
  title,
  version,
  actions,
  labelledBy,
}: {
  id: string;
  title: string;
  version: number;
  actions: readonly TaskAction[];
  /** id của phần tử đặt tên cho nhóm nút (tiêu đề khối, tên việc). */
  labelledBy: string;
}) {
  return (
    <div className="row">
      {actions.map((a) => {
        const ask = CONFIRM[a];
        return (
          <ApiForm
            key={a}
            action={`/api/app/tasks/${id}/${a}`}
            submit={ACTION[a]}
            success={t("tasks.detail.actionDone")}
            values={{ version }}
            labelledBy={labelledBy}
            plain={a !== "start" && a !== "submit" && a !== "accept"}
            confirm={ask && { ...ask, object: title }}
          />
        );
      })}
    </div>
  );
}
