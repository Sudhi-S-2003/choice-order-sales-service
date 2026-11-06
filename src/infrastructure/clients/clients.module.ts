import { Global, Module } from '@nestjs/common';
import { ComplianceClient } from './compliance.client';
import { CustomerClient } from './customer.client';

@Global()
@Module({
  providers: [CustomerClient, ComplianceClient],
  exports: [CustomerClient, ComplianceClient],
})
export class ClientsModule {}
