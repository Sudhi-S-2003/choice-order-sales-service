import { Global, Module } from '@nestjs/common';
import { CustomerReaderService } from './customer-reader.service';
import { LogisticsReaderService } from './logistics-reader.service';
import { StaffReaderService } from './staff-reader.service';
import { InventoryReaderService } from './inventory-reader.service';
import { ProcurementReaderService } from './procurement-reader.service';
import { ComplianceSettingsReaderService } from './compliance-settings-reader.service';

/**
 * Read-only pg pools onto sibling services' contract views (AGENT.md §3.5).
 */
@Global()
@Module({
  providers: [CustomerReaderService, LogisticsReaderService, StaffReaderService, InventoryReaderService, ProcurementReaderService, ComplianceSettingsReaderService],
  exports: [CustomerReaderService, LogisticsReaderService, StaffReaderService, InventoryReaderService, ProcurementReaderService, ComplianceSettingsReaderService],
})
export class ReadersModule {}
