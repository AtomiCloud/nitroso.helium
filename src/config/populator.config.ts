import { IsISO8601, IsInt, IsNumber, IsOptional, IsPositive, Matches, Max, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

// A KTMB release KTMB has announced ahead (e.g. "March 2027 opens 1 Dec 12pm").
// From `at` for the boost window, every date in [from, to] is watched at full
// power, even when KTMB's search already shows those dates before sales open.
export class ScheduledRelease {
  // ISO time the release opens, with offset, e.g. 2026-12-01T12:00:00+08:00
  @IsISO8601({ strict: true })
  at!: string;

  // first and last released travel dates, dd-mm-yyyy
  @Matches(/^\d{2}-\d{2}-\d{4}$/)
  from!: string;

  @Matches(/^\d{2}-\d{2}-\d{4}$/)
  to!: string;
}

export class PopulatorConfig {
  @IsNumber()
  @IsPositive()
  delay: number;

  // hours a released date stays at full power (default 72)
  @IsNumber()
  @IsPositive()
  @IsOptional()
  boostHours?: number;

  // open dates with waiting bookings to read again, at most this many per run
  // (default 0 = off). Each is due every 3 h (next 28 days) or 6 h (later).
  // One lower-case word: the environment (ATOMI_APP__POPULATOR__RECHECK) can
  // only reach such keys.
  @IsInt()
  @Min(0)
  @IsOptional()
  recheck?: number;

  // before asking KTMB: seconds to listen for the lists the pollers publish
  // (default 0 = off, 20 at most). Dates they are silent about are read from
  // KTMB. A number, not a switch: "false" from the environment would be true.
  @IsInt()
  @Min(0)
  @Max(20)
  @IsOptional()
  pollerlists?: number;

  @ValidateNested({ each: true })
  @Type(() => ScheduledRelease)
  @IsOptional()
  releases?: ScheduledRelease[];
}
