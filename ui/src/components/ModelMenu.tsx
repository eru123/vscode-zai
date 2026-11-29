import Menu, { MenuItem } from './Menu';

interface ModelMenuProps {
  model: string;
  models: string[];
  onSelect: (model: string) => void;
  onClose: () => void;
}

/** The model picker behind the composer's model label; the current model is checked. */
export default function ModelMenu({ model, models, onSelect, onClose }: ModelMenuProps) {
  const options = model && !models.includes(model) ? [model, ...models] : models;
  return (
    <Menu onClose={onClose} label="Model" className="composer-menu model-menu">
      {options.length === 0 && <div className="menu-empty">No models reported</div>}
      {options.map((option) => (
        <MenuItem
          key={option}
          checked={option === model}
          label={option}
          onSelect={() => {
            onSelect(option);
            onClose();
          }}
        />
      ))}
    </Menu>
  );
}
