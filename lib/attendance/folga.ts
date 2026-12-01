/** Folga do rodízio: vale enquanto a data estiver no futuro. */
export function estaDeFolga(
  pausadoAte: string | null | undefined,
  agora: Date = new Date(),
): boolean {
  return !!pausadoAte && new Date(pausadoAte) > agora;
}
