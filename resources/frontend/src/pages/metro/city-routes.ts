import { words } from '@/lib/format';

export type CityRoute = { id: number; title: string; slug: string; difficulty: string; walking_distance_km: string | number | null; accessible: boolean };

/** "Easy, 3.5 km, suitable for wheelchairs" */
export const routeFacts = ({ difficulty, walking_distance_km: km, accessible }: CityRoute): string =>
    [words(difficulty), km !== null && `${Number(km)} km`, accessible && 'suitable for wheelchairs'].filter(Boolean).join(', ');
