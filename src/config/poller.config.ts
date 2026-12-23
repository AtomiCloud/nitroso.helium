import { IsBoolean, IsOptional } from 'class-validator';

export class PollerConfig {
  // The poller sets that watch the same date take turns, about half a beat apart, instead of drifting. Default off.
  @IsOptional()
  @IsBoolean()
  takeTurns?: boolean;
}
