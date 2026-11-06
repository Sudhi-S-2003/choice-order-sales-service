import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { SAFE_ID } from '../dto/list-query';

/**
 * A path id of the shape ids have here (not all are UUIDs: cust-002). A NUL byte or similar would otherwise make
 * PostgreSQL reject the statement and turn a bad id into a 500.
 */
@Injectable()
export class SafeIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (typeof value !== 'string' || value.length > 64 || !SAFE_ID.test(value)) {
      throw new BadRequestException('id contains invalid characters');
    }
    return value;
  }
}
