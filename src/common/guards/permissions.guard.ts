import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from '../decorators/permissions.decorator';

/** True when the permissions hold any of `required`. A superuser wildcard holds everything. */
export function holdsAnyPermission(held: string[] | null | undefined, required: string[]): boolean {
  if (!held) return false;
  if (held.includes('*') || held.includes('*.*')) return true;
  return required.some((perm) => held.includes(perm));
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredPermissions || requiredPermissions.length === 0) {
      return true;
    }

    const { user } = context.switchToHttp().getRequest();
    if (!user || !user.permissions) {
      throw new ForbiddenException('AUTH_INSUFFICIENT_PERMISSIONS');
    }

    if (!holdsAnyPermission(user.permissions, requiredPermissions)) {
      throw new ForbiddenException(
        `Operation requires one of permissions: [${requiredPermissions.join(', ')}]`,
      );
    }

    return true;
  }
}
