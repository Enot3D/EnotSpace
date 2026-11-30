import { signInWithEmailAndPassword, signOut as firebaseSignOut, onAuthStateChanged } from 'firebase/auth';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, db } from './config';
import { workspaceRequest } from '../services/workspace';
import { clearLegacyCache } from '../data/sessionCache';

// Роли пользователей (для обратной совместимости)
export const ROLES = {
  ADMIN: 'admin',
  OWNER_ASSISTANT: 'owner_assistant',
  MANAGER: 'manager',
  OPERATOR: 'operator',
};

// Права доступа по ролям (встроенные роли для обратной совместимости)
export const PERMISSIONS = {
  [ROLES.ADMIN]: {
    canManageUsers: true,
    canManageRoles: false,
    canViewFinance: true,
    canEditOrders: true,
    canEditClients: true,
    canEditWarehouse: true,
    canEditPrinters: true,
    canEditGoals: true,
    canEditSettings: true,
    sections: {
      dashboard: true,
      daily: true,
      orders: true,
      warehouse: true,
      finance: true,
      printers: true,
      clients: true,
      goals: true,
      stone: true,
      more: true,
      reminders: true,
    }
  },
  [ROLES.OWNER_ASSISTANT]: {
    canManageUsers: false,
    canManageRoles: false,
    canViewFinance: true,
    canEditOrders: true,
    canEditClients: true,
    canEditWarehouse: true,
    canEditPrinters: true,
    canEditGoals: true,
    canEditSettings: true,
    sections: {
      dashboard: true,
      daily: true,
      orders: true,
      warehouse: true,
      finance: true,
      printers: true,
      clients: true,
      goals: true,
      stone: true,
      more: true,
      reminders: true,
    }
  },
  [ROLES.MANAGER]: {
    canManageUsers: false,
    canManageRoles: false,
    canViewFinance: false,
    canEditOrders: true,
    canEditClients: true,
    canEditWarehouse: true,
    canEditPrinters: false,
    canEditGoals: false,
    canEditSettings: false,
    sections: {
      dashboard: false,
      daily: true,
      orders: true,
      warehouse: false,
      finance: false,
      printers: false,
      clients: false,
      goals: false,
      stone: false,
      more: true,
      reminders: false,
    }
  },
  [ROLES.OPERATOR]: {
    canManageUsers: false,
    canManageRoles: false,
    canViewFinance: false,
    canEditOrders: true,
    canEditClients: false,
    canEditWarehouse: false,
    canEditPrinters: true,
    canEditGoals: false,
    canEditSettings: false,
    sections: {
      dashboard: false,
      daily: true,
      orders: true,
      warehouse: false,
      finance: false,
      printers: false,
      clients: false,
      goals: false,
      stone: false,
      more: true,
      reminders: false,
    }
  },
};


export function isActiveProfile(profile) {
  return profile?.active === true &&
    typeof profile.orgId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(profile.orgId) &&
    Object.hasOwn(PERMISSIONS, profile.role);
}

export async function createUser(email, password, role, displayName) {
  try {
    return await workspaceRequest('/users/invite', { body: { email, password, role, displayName } });
  } catch (error) {
    return { success: false, error: error.message };
  }
}

export async function signIn(email, password) {
  try {
    const { user } = await signInWithEmailAndPassword(auth, email, password);
    return { success: true, user };
  } catch {
    return { success: false, error: 'Не удалось войти. Проверьте email и пароль.' };
  }
}

export async function signOut() {
  clearLegacyCache();
  await firebaseSignOut(auth);
}

export function hasPermissionSync(roleId, permission) {
  return Object.hasOwn(PERMISSIONS, roleId) && PERMISSIONS[roleId][permission] === true;
}

export function hasSectionAccessSync(roleId, sectionId) {
  return Object.hasOwn(PERMISSIONS, roleId) && PERMISSIONS[roleId].sections[sectionId] === true;
}

export function onAuthChange(callback) {
  return onAuthStateChanged(auth, callback);
}

export function watchUserProfile(uid, callback) {
  return onSnapshot(doc(db, 'users', uid), { includeMetadataChanges: true }, snapshot => {
    callback(snapshot.metadata.fromCache ? null : snapshot.data());
  }, () => callback(null));
}
