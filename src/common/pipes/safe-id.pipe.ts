import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { SAFE_ID } from '../dto/list-query';
import { ERROR_CODES } from '../constants/business.constants';

/**
 * A path id of the shape ids have here (not all are UUIDs: cust-002). A NUL byte or similar would otherwise make
 * PostgreSQL reject the statement and turn a bad id into a 500. Answers 400 INVALID_ID, as every service does (desks/07 path ids);
 * until 12 Dec 2026 it threw a plain message, so the filter answered the code "Bad Request" (test review, api-integration tests/113).
 */
@Injectable()
export class SafeIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (typeof value !== 'string' || value.length > 64 || !SAFE_ID.test(value)) {
      throw new BadRequestException({ error: ERROR_CODES.INVALID_ID, message: 'id contains invalid characters' });
    }
    return value;
  }
}
