import React, { useMemo } from 'react';
import { View, StyleSheet } from 'react-native';
import { generateQrMatrix } from '../utils/qrCode';

interface QRCodeViewProps {
  value: string;
  size?: number;
  color?: string;
  backgroundColor?: string;
}

export const QRCodeView: React.FC<QRCodeViewProps> = React.memo(
  ({ value, size = 200, color = '#0F172A', backgroundColor = '#FFFFFF' }) => {
    const matrix = useMemo(() => {
      try {
        return generateQrMatrix(value);
      } catch {
        return [];
      }
    }, [value]);

    if (!matrix.length) return null;

    const gridSize = matrix.length;
    const cellSize = Math.floor(size / (gridSize + 4)); // Include 2-cell quiet zone padding

    return (
      <View
        style={[
          styles.container,
          {
            backgroundColor,
            padding: cellSize * 2,
            width: cellSize * (gridSize + 4),
            height: cellSize * (gridSize + 4),
          },
        ]}
      >
        {matrix.map((row, rIdx) => (
          <View key={`r-${rIdx}`} style={styles.row}>
            {row.map((cell, cIdx) => (
              <View
                key={`c-${cIdx}`}
                style={{
                  width: cellSize,
                  height: cellSize,
                  backgroundColor: cell ? color : backgroundColor,
                }}
              />
            ))}
          </View>
        ))}
      </View>
    );
  }
);

const styles = StyleSheet.create({
  container: {
    borderRadius: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  row: {
    flexDirection: 'row',
  },
});
