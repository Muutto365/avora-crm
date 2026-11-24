import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { Repository } from 'typeorm';

import { RowLevelPermissionPredicateGroupEntity } from 'src/engine/avora/row-level-permission/entities/row-level-permission-predicate-group.entity';
import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';
import { type FlatRowLevelPermissionPredicateGroupMaps } from 'src/engine/avora/row-level-permission/types/flat-row-level-permission-predicate-group.type';
import { createEmptyFlatEntityMaps } from 'src/engine/metadata-modules/flat-entity/constant/create-empty-flat-entity-maps.constant';
import { WorkspaceCache } from 'src/engine/workspace-cache/decorators/workspace-cache.decorator';
import { WorkspaceCacheProvider } from 'src/engine/workspace-cache/interfaces/workspace-cache-provider.service';

// Always empty. A workspace that holds rows in this table is refused, so
// data written by another distribution is never served without its rules.
@Injectable()
@WorkspaceCache('flatRowLevelPermissionPredicateGroupMaps', { packingPonderation: 1 })
export class WorkspaceFlatRowLevelPermissionPredicateGroupMapCacheService extends WorkspaceCacheProvider<FlatRowLevelPermissionPredicateGroupMaps> {
  constructor(
    @InjectRepository(RowLevelPermissionPredicateGroupEntity)
    private readonly repository: Repository<RowLevelPermissionPredicateGroupEntity>,
  ) {
    super();
  }

  async computeForCache(workspaceId: string): Promise<FlatRowLevelPermissionPredicateGroupMaps> {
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
