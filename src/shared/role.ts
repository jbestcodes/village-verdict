export type Role = 'VILLAGER' | 'IMPOSTOR';

export const isRole = (value: unknown): value is Role => {
  return value === 'VILLAGER' || value === 'IMPOSTOR';
};
