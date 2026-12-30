import './Nrf52840DkElement';

interface Nrf52840DkProps {
  id?: string;
  x?: number;
  y?: number;
}

declare global {
  namespace JSX {
    interface IntrinsicElements {
      'velxio-nrf52840-dk': any;
    }
  }
}

export const Nrf52840Dk = ({ id = 'nrf52840-dk', x = 0, y = 0 }: Nrf52840DkProps) => (
  <velxio-nrf52840-dk id={id} style={{ position: 'absolute', left: `${x}px`, top: `${y}px` }} />
);
