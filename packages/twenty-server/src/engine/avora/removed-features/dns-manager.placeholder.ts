import { Injectable } from '@nestjs/common';

import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import { type DomainValidRecords } from 'src/engine/core-modules/dns-manager/dtos/domain-valid-records';

type HostnameOptions = { isPublicDomain?: boolean };

// Custom hostnames are handled outside the application. Every member
// refuses: no hostname is registered, checked, refreshed or deleted here.
@Injectable()
export class DnsManagerService {
  async registerHostname(
    _hostname: string,
    _options?: HostnameOptions,
  ): Promise<never> {
    throw new RemovedFeatureError('DnsManager', 'registerHostname');
  }

  async updateHostname(
    _fromHostname: string,
    _toHostname: string,
    _options?: HostnameOptions,
  ): Promise<never> {
    throw new RemovedFeatureError('DnsManager', 'updateHostname');
  }

  async deleteHostnameSilently(
    _hostname: string,
    _options?: HostnameOptions,
  ): Promise<never> {
    throw new RemovedFeatureError('DnsManager', 'deleteHostnameSilently');
  }

  async getHostnameWithRecords(
    _hostname: string,
    _options?: HostnameOptions,
  ): Promise<DomainValidRecords | undefined> {
    throw new RemovedFeatureError('DnsManager', 'getHostnameWithRecords');
  }

  async refreshHostname(
    _hostname: string,
    _options?: HostnameOptions,
  ): Promise<DomainValidRecords | undefined> {
    throw new RemovedFeatureError('DnsManager', 'refreshHostname');
  }

  async isHostnameWorking(
    _hostname: string,
    _options?: HostnameOptions,
  ): Promise<boolean> {
    throw new RemovedFeatureError('DnsManager', 'isHostnameWorking');
  }
}
