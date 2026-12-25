import React from 'react';
import {
  SafeAreaView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';

function App() {
  return (
    <SafeAreaView style={styles.root}>
      <StatusBar barStyle="light-content" backgroundColor="#07111f" />
      <View style={styles.card}>
        <Text style={styles.kicker}>SIMUWEB · LIVE RELOAD</Text>
        <Text style={styles.title}>React Native</Text>
        <Text style={styles.body}>
          Edit App.tsx in the terminal harness and save — this screen reloads
          live inside the simulator.
        </Text>
        <View style={styles.row}>
          <Text style={styles.label}>Bundler</Text>
          <Text style={styles.value}>Metro · file sync</Text>
        </View>
        <View style={styles.row}>
          <Text style={styles.label}>Engine</Text>
          <Text style={styles.value}>Hermes · iOS Simulator</Text>
        </View>
        <View style={styles.pill}>
          <Text style={styles.pillText}>LIVE · React Native 0.89</Text>
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#07111f',
    padding: 24,
    justifyContent: 'center',
  },
  card: {
    borderRadius: 24,
    padding: 24,
    backgroundColor: '#0f2036',
    borderWidth: 1,
    borderColor: '#24466b',
  },
  kicker: {
    color: '#61dafb',
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1.6,
    marginBottom: 10,
  },
  title: {
    color: '#f4f8ff',
    fontSize: 34,
    fontWeight: '800',
    marginBottom: 12,
  },
  body: {
    color: '#b8c8dc',
    fontSize: 15,
    lineHeight: 22,
    marginBottom: 22,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: '#1d3854',
  },
  label: {
    color: '#7f9bb9',
    fontSize: 13,
  },
  value: {
    color: '#e6f2ff',
    fontSize: 13,
    fontWeight: '600',
  },
  pill: {
    marginTop: 20,
    alignSelf: 'flex-start',
    borderRadius: 999,
    backgroundColor: '#123f5c',
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  pillText: {
    color: '#9ae6ff',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
});

export default App;
