import { RemovedFeatureError } from 'src/engine/avora/removed-features/removed-feature.error';

// Wraps a placeholder instance so that any member it does not define refuses
// when called. Defined members carry their own documented, denying behaviour.
// Reported as absent: promise detection, serialisation and the framework's
// lifecycle hooks probe for these names and must not trigger a refusal.
const ABSENT_KEYS = new Set([
  'then',
  'toJSON',
  'inspect',
  'onModuleInit',
  'onApplicationBootstrap',
  'onModuleDestroy',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
]);

export const failClosed = <TInstance extends object>(
  instance: TInstance,
  feature: string,
): TInstance =>
  new Proxy(instance, {
    get: (target, property, receiver) => {
      if (typeof property === 'symbol' || property in target) {
        return Reflect.get(target, property, receiver);
      }

      if (ABSENT_KEYS.has(property)) {
        return undefined;
      }

      return () => {
        throw new RemovedFeatureError(feature, property);
      };
    },
  });
