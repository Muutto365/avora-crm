import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { Repository } from 'typeorm';

import { RowLevelPermissionPredicateEntity } from 'src/engine/avora/row-level-permission/entities/row-level-permission-predicate.entity';
import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import { type FlatRowLevelPermissionPredicateMaps } from 'src/engine/avora/row-level-permission/types/flat-row-level-permission-predicate.type';
import { createEmptyFlatEntityMaps } from 'src/engine/metadata-modules/flat-entity/constant/create-empty-flat-entity-maps.constant';
import { WorkspaceCache } from 'src/engine/workspace-cache/decorators/workspace-cache.decorator';
import { WorkspaceCacheProvider } from 'src/engine/workspace-cache/interfaces/workspace-cache-provider.service';

// Always empty. A workspace that holds rows in this table is refused, so
// data written by another distribution is never served without its rules.
@Injectable()
@WorkspaceCache('flatRowLevelPermissionPredicateMaps', { packingPonderation: 1 })
export class WorkspaceFlatRowLevelPermissionPredicateMapCacheService extends WorkspaceCacheProvider<FlatRowLevelPermissionPredicateMaps> {
  constructor(
    @InjectRepository(RowLevelPermissionPredicateEntity)
    private readonly repository: Repository<RowLevelPermissionPredicateEntity>,
  ) {
    super();
  }

  async computeForCache(workspaceId: string): Promise<FlatRowLevelPermissionPredicateMaps> {
    const count = await this.repository.count({
      where: { workspaceId },
      withDeleted: false,
    });

    if (count > 0) {
      throw new RemovedFeatureError('RowLevelPermission', 'existingRows');
    }

    return createEmptyFlatEntityMaps();
  }
}
