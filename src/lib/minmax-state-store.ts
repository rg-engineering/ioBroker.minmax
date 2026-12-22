import type { Minmax } from "../main";
import { formatDateTimeInZone, formatTimeInZone, parseDateTimeInZone } from "./timezone-utils";
import type { Extremum, MinMaxCalculationResult, MinMaxStatistics, PeriodStatistics } from "./types";

interface StoredState {
    val: ioBroker.StateValue;
    ts?: number;
    lc?: number;
}

const statisticFields = [
    "TodayMin",
    "TodayMinTime",
    "TodayMax",
    "TodayMaxTime",
    "MonthMin",
    "MonthMinDate",
    "MonthMax",
    "MonthMaxDate",
    "YearMin",
    "YearMinDate",
    "YearMax",
    "YearMaxDate",
] as const;

const differenceFields = ["TodayDiff", "MonthDiff", "YearDiff"] as const;

function hasCustomConfiguration(object: ioBroker.Object | null | undefined): boolean {
    const custom = object?.common.custom;
    return !!custom && Object.keys(custom).length > 0;
}

export default class MinmaxStateStore {
    public constructor(
        private readonly adapter: Minmax,
        private readonly timeZone: string,
    ) {}

    public async ensureObjects(logName: string, includeDifferences: boolean): Promise<void> {
        await this.adapter.setObjectNotExistsAsync(logName, {
            type: "channel",
            common: { name: "min and max" },
            native: { location: logName },
        });
        const channel = await this.adapter.getObjectAsync(logName);
        if (channel?.type === "channel" && channel.common.role !== undefined) {
            const common = { ...channel.common };
            delete common.role;
            await this.adapter.setObjectAsync(logName, { ...channel, common });
        }

        const numericStates = [
            ["TodayMin", "todays minimum value"],
            ["TodayMax", "todays maximum value"],
            ["MonthMin", "month minimum value"],
            ["MonthMax", "month maximum value"],
            ["YearMin", "year minimum value"],
            ["YearMax", "year maximum value"],
        ] as const;
        const stringStates = [
            ["TodayMinTime", "todays minimum value time"],
            ["TodayMaxTime", "todays maximum value time"],
            ["MonthMinDate", "month minimum value date"],
            ["MonthMaxDate", "month maximum value date"],
            ["YearMinDate", "year minimum value date"],
            ["YearMaxDate", "year maximum value date"],
        ] as const;
        for (const [field, name] of numericStates) {
            await this.ensureState(`${logName}.${field}`, name, "number");
        }
        for (const [field, name] of stringStates) {
            await this.ensureState(`${logName}.${field}`, name, "string");
        }
        if (includeDifferences) {
            const names = ["today diff value", "month diff value", "year diff value"] as const;
            for (const [index, field] of differenceFields.entries()) {
                await this.ensureState(`${logName}.${field}`, names[index], "number");
            }
        }
    }

    public async loadStatistics(logName: string): Promise<MinMaxStatistics> {
        const [day, month, year] = await Promise.all([
            this.loadPeriod(logName, "TodayMin", "TodayMax", "TodayMinTime", "TodayMaxTime"),
            this.loadPeriod(logName, "MonthMin", "MonthMax", "MonthMinDate", "MonthMaxDate"),
            this.loadPeriod(logName, "YearMin", "YearMax", "YearMinDate", "YearMaxDate"),
        ]);
        return { day, month, year };
    }

    public async saveCalculation(
        logName: string,
        previous: MinMaxStatistics,
        result: MinMaxCalculationResult,
    ): Promise<void> {
        await Promise.all([
            this.savePeriod(logName, "Today", previous.day, result.statistics.day),
            this.savePeriod(logName, "Month", previous.month, result.statistics.month),
            this.savePeriod(logName, "Year", previous.year, result.statistics.year),
        ]);
        if (result.differences) {
            await Promise.all([
                this.adapter.setStateAsync(`${logName}.TodayDiff`, { val: result.differences.day, ack: true }),
                this.adapter.setStateAsync(`${logName}.MonthDiff`, { val: result.differences.month, ack: true }),
                this.adapter.setStateAsync(`${logName}.YearDiff`, { val: result.differences.year, ack: true }),
            ]);
        }
    }

    public async removeDifferences(logName: string): Promise<void> {
        for (const field of differenceFields) {
            await this.deleteObjectIfUnlinked(`${logName}.${field}`);
        }
    }

    public async moveOutput(oldLogName: string, newLogName: string, includeDifferences: boolean): Promise<void> {
        if (oldLogName === newLogName) {
            return;
        }

        await this.ensureObjects(newLogName, includeDifferences);
        const fields: readonly string[] = includeDifferences
            ? [...statisticFields, ...differenceFields]
            : statisticFields;
        for (const field of fields) {
            const oldState = await this.adapter.getStateAsync(`${oldLogName}.${field}`);
            if (oldState) {
                await this.adapter.setStateAsync(`${newLogName}.${field}`, {
                    val: oldState.val,
                    ack: oldState.ack,
                    ts: oldState.ts,
                });
            }
        }
        await this.removeOutput(oldLogName);
    }

    public async removeOutput(logName: string): Promise<void> {
        const channel = await this.adapter.getObjectAsync(logName);
        if (hasCustomConfiguration(channel)) {
            this.adapter.log.warn(`Keeping output channel ${logName} because it has custom configuration`);
            return;
        }

        const fields: readonly string[] = [...statisticFields, ...differenceFields];
        let hasLinkedStates = false;
        for (const field of fields) {
            const deleted = await this.deleteObjectIfUnlinked(`${logName}.${field}`);
            hasLinkedStates ||= !deleted;
        }
        if (hasLinkedStates) {
            this.adapter.log.warn(`Keeping output channel ${logName} because one or more output states have custom configuration`);
            return;
        }
        await this.deleteObjectIfUnlinked(logName);
    }

    private async deleteObjectIfUnlinked(id: string): Promise<boolean> {
        const object = await this.adapter.getObjectAsync(id);
        if (!object) {
            return true;
        }
        if (hasCustomConfiguration(object)) {
            this.adapter.log.warn(`Keeping object ${id} because it has custom configuration`);
            return false;
        }
        await this.adapter.delObjectAsync(id);
        return true;
    }

    private async ensureState(id: string, name: string, type: "number" | "string"): Promise<void> {
        const role = type === "string" ? "date" : "value";
        await this.adapter.setObjectNotExistsAsync(id, {
            type: "state",
            common: {
                name,
                role,
                type,
                unit: "",
                read: true,
                write: false,
            },
            native: { location: id },
        });
        await this.adapter.extendObjectAsync(id, { common: { name, role } });
    }

    private async loadPeriod(
        logName: string,
        minName: string,
        maxName: string,
        minDateName: string,
        maxDateName: string,
    ): Promise<PeriodStatistics | null> {
        const [minimumState, maximumState, minimumDateState, maximumDateState] = await Promise.all([
            this.adapter.getStateAsync(`${logName}.${minName}`),
            this.adapter.getStateAsync(`${logName}.${maxName}`),
            this.adapter.getStateAsync(`${logName}.${minDateName}`),
            this.adapter.getStateAsync(`${logName}.${maxDateName}`),
        ]);
        const minimum = this.toExtremum(minimumState, minimumDateState, `${logName}.${minName}`);
        const maximum = this.toExtremum(maximumState, maximumDateState, `${logName}.${maxName}`);
        return minimum && maximum ? { minimum, maximum } : null;
    }

    private toExtremum(
        state: StoredState | null | undefined,
        dateState: StoredState | null | undefined,
        stateId: string,
    ): Extremum | null {
        if (!state || typeof state.val !== "number" || !Number.isFinite(state.val)) {
            return null;
        }

        let timestamp: number | undefined = typeof state.ts === "number" && Number.isFinite(state.ts) && state.ts > 0
            ? state.ts
            : typeof state.lc === "number" && Number.isFinite(state.lc) && state.lc > 0
                ? state.lc
                : undefined;
        if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
            if (typeof dateState?.val === "string") {
                timestamp = parseDateTimeInZone(dateState.val, this.timeZone) ?? undefined;
            }
        }
        if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
            this.adapter.log.warn(
                `Cannot determine the period timestamp for existing statistic ${stateId}; preserving its value until a new extremum is recorded`,
            );
            timestamp = Date.now();
        }
        return { value: state.val, timestamp };
    }

    private async savePeriod(
        logName: string,
        periodName: "Today" | "Month" | "Year",
        previous: PeriodStatistics | null,
        current: PeriodStatistics,
    ): Promise<void> {
        const writes: Promise<unknown>[] = [];
        if (!previous || previous.minimum !== current.minimum) {
            writes.push(this.adapter.setStateAsync(`${logName}.${periodName}Min`, { val: current.minimum.value, ack: true }));
            writes.push(this.adapter.setStateAsync(`${logName}.${periodName}Min${periodName === "Today" ? "Time" : "Date"}`, {
                val: periodName === "Today"
                    ? formatTimeInZone(current.minimum.timestamp, this.timeZone)
                    : formatDateTimeInZone(current.minimum.timestamp, this.timeZone),
                ack: true,
            }));
        }
        if (!previous || previous.maximum !== current.maximum) {
            writes.push(this.adapter.setStateAsync(`${logName}.${periodName}Max`, { val: current.maximum.value, ack: true }));
            writes.push(this.adapter.setStateAsync(`${logName}.${periodName}Max${periodName === "Today" ? "Time" : "Date"}`, {
                val: periodName === "Today"
                    ? formatTimeInZone(current.maximum.timestamp, this.timeZone)
                    : formatDateTimeInZone(current.maximum.timestamp, this.timeZone),
                ack: true,
            }));
        }
        await Promise.all(writes);
    }

    }
