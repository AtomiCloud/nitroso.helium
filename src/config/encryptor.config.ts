import { IsOptional, IsString } from 'class-validator';

// The key tin seals the KTMB pool sessions with (ATOMI_ENCRYPTOR__KEY, the same value tin uses).
// Only needed when a job hands over sealed sessions instead of a plain token.
export class EncryptorConfig {
  @IsOptional()
  @IsString()
  key?: string;
}
