import { BRAND_GRADIENTS } from "../../../../src/shared/design-system/tokens/brand";
import { Section } from "./primitives";

export function BrandColors() {
  return (
    <Section
      title="Colorways and plugin gradients"
      description="Each pair shows the highlight and base color. Settings adds a lighting layer for each theme."
    >
      <div className="brand-gradient-grid">
        {BRAND_GRADIENTS.map((gradient) => (
          <div
            key={gradient.category}
            className="flex w-full min-w-0 flex-col gap-2"
          >
            <div
              className="h-16 rounded-md"
              style={{
                background: `var(--art-plugin-${gradient.category}-gradient)`,
              }}
            />
            <span className="text-body-sm text-primary">{gradient.name}</span>
            <span className="text-body-sm text-secondary">
              {gradient.start} → {gradient.end}
            </span>
            <p className="text-body-sm text-secondary">{gradient.compromise}</p>
          </div>
        ))}
      </div>
    </Section>
  );
}
